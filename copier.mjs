// ─────────────────────────────────────────────────────────────────────────────
// OANDA Telegram Copier (relay)
// Mirrors [COPY] signal lines posted by the engines' Telegram bot onto N OANDA
// accounts. Every mirrored order carries a guaranteed stop, so an account is
// always protected at the broker even if this relay dies.
//
// SAFE BY DEFAULT:
//   • Ships in DRY_RUN (parses + logs, places NO real orders).  Set DRY_RUN=0 to go live.
//   • Ships DISARMED unless ARM_ON_BOOT=1.
//   • Test on PRACTICE first (OANDA_ENV unset). Only set OANDA_ENV=live after demo passes.
//
// Reliability for a Telegram transport (the fragile part you chose):
//   • Idempotency: each signal has an id; a duplicate/re-polled message never double-fires.
//   • Reconcile loop: every 30s each account is checked against the latest engine intent;
//       a position that SHOULD be flat (missed close) is closed. Mismatches are alerted, not
//       blindly re-opened late (chasing a moved price is worse than skipping).
//   • Staleness guard: if no engine signal arrives for STALE_MIN minutes during the week, it alerts.
//   • Kill switch: POST /flatten-all closes every account and disarms.
// ─────────────────────────────────────────────────────────────────────────────
import http from 'http';
import fs from 'fs';

const num = (v, d) => (v == null || v === '' ? d : +v);
const ENV  = String(process.env.OANDA_ENV || 'practice').toLowerCase() === 'live' ? 'live' : 'practice';
const HOST = ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
const DRY_RUN   = process.env.DRY_RUN !== '0';                  // default ON — no real orders
const TG_TOKEN  = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT   = String(process.env.TELEGRAM_CHAT_ID || '');   // only act on messages from this chat
const DASH      = process.env.DASH_TOKEN || '';
const DATA_DIR  = process.env.DATA_DIR || '.';
const PORT      = num(process.env.PORT, 8080);
const STALE_MIN = num(process.env.STALE_MIN, 20);
const RISK_PCT  = num(process.env.RISK_PCT, 0.5) / 100;         // default risk per trade = 0.5% of each account's NAV
const VOL_CAP_FX = 1_000_000, VOL_CAP_METAL = 500;
let armed = process.env.ARM_ON_BOOT === '1';

// client accounts: CLIENT1_KEY / CLIENT1_ACCT / CLIENT1_NAME / CLIENT1_RISK_PCT (optional), up to 12
const clients = [];
for (let i = 1; i <= 12; i++) {
  const key = process.env[`CLIENT${i}_KEY`], acct = process.env[`CLIENT${i}_ACCT`];
  if (!key || !acct) continue;
  clients.push({ name: process.env[`CLIENT${i}_NAME`] || `client${i}`, key, acct,
    riskPct: process.env[`CLIENT${i}_RISK_PCT`] != null ? num(process.env[`CLIENT${i}_RISK_PCT`], 0.5) / 100 : RISK_PCT });
}

const pip = (instr) => (/XAU|XAG/.test(instr) ? 1.0 : /JPY/.test(instr) ? 0.01 : 1e-4);
let killed = false, lastSignalAt = Date.now(), tgOffset = 0;
const seen = new Set();         // processed signal ids (idempotency)
const expected = {};            // expected[instr] = { side:'SHORT'|'LONG'|'FLAT', slPips, id }
const activity = [];
function rec(m) { activity.unshift({ t: new Date().toISOString(), m }); if (activity.length > 200) activity.length = 200; console.log(`[${new Date().toISOString()}] ${m}`); }

const STATE = `${DATA_DIR}/copier_state.json`;
function save() { try { fs.writeFileSync(STATE, JSON.stringify({ tgOffset, seen: [...seen].slice(-3000), expected, armed })); } catch (_) {} }
function load() { try { const s = JSON.parse(fs.readFileSync(STATE)); tgOffset = s.tgOffset || 0; (s.seen || []).forEach((x) => seen.add(x)); Object.assign(expected, s.expected || {}); if (s.armed != null) armed = s.armed; } catch (_) {} }
load();

const oaHeaders = (key) => ({ Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' });
async function oaGet(c, path) {
  let r;
  for (let a = 0; a < 4; a++) {                                  // retry transient 5xx (the same hardening the engines use)
    r = await fetch(`${HOST}/v3/accounts/${c.acct}${path}`, { headers: oaHeaders(c.key) });
    if (r.ok || r.status === 404) break;
    if (r.status < 500) break;
    await new Promise((z) => setTimeout(z, 400 * (a + 1)));
  }
  return { ok: r.ok, status: r.status, j: await r.json().catch(() => ({})) };
}
async function accountNAV(c) { const r = await oaGet(c, '/summary'); return r.ok ? +(r.j.account?.NAV || r.j.account?.balance || 0) : 0; }
async function netUnits(c, instr) { const r = await oaGet(c, `/positions/${instr}`); if (r.status === 404) return 0; const p = r.j.position || {}; return Number(p.long?.units || 0) + Number(p.short?.units || 0); }

function sizeFor(nav, instr, slPips, riskPct) {                  // risk-based: units = (NAV * risk) / (stop in quote ccy). Assumes a USD-denominated account.
  const cap = /XAU|XAG/.test(instr) ? VOL_CAP_METAL : VOL_CAP_FX;
  const riskQuote = nav * riskPct;                              // approx: NAV treated as quote-ccy; fine for USD accounts, approximate for crosses
  const lossPerUnit = slPips * pip(instr);                      // quote-ccy loss per 1 unit if the stop is hit
  if (lossPerUnit <= 0) return 0;
  return Math.max(0, Math.min(cap, Math.floor(riskQuote / lossPerUnit)));
}

async function placeOrder(c, instr, side, units, slPips) {
  if (units < 1) { rec(`  ${c.name}: skip ${instr} ${side} — 0 units`); return; }
  const signed = side === 'SHORT' ? -units : units;
  const dist = (slPips * pip(instr)).toFixed(5);
  if (DRY_RUN) { rec(`  DRY ${c.name}: OPEN ${side} ${units} ${instr} sl=${slPips}p`); return; }
  const order = { type: 'MARKET', instrument: instr, units: String(signed), timeInForce: 'FOK', positionFill: 'DEFAULT',
    guaranteedStopLossOnFill: { distance: dist, timeInForce: 'GTC' } };
  const r = await fetch(`${HOST}/v3/accounts/${c.acct}/orders`, { method: 'POST', headers: oaHeaders(c.key), body: JSON.stringify({ order }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.orderRejectTransaction) { rec(`  ‼ ${c.name}: OPEN rejected ${instr} ${side} — ${JSON.stringify(j.orderRejectTransaction || j).slice(0, 160)}`); return; }
  rec(`  ✓ ${c.name}: OPEN ${side} ${units} ${instr} @ ${j.orderFillTransaction?.price}`);
}
async function closePos(c, instr, reason = '') {
  const net = await netUnits(c, instr);
  if (net === 0) return;
  if (DRY_RUN) { rec(`  DRY ${c.name}: CLOSE ${instr} (${reason})`); return; }
  const body = net > 0 ? { longUnits: 'ALL' } : { shortUnits: 'ALL' };
  const r = await fetch(`${HOST}/v3/accounts/${c.acct}/positions/${instr}/close`, { method: 'PUT', headers: oaHeaders(c.key), body: JSON.stringify(body) });
  if (!r.ok) { rec(`  ‼ ${c.name}: CLOSE failed ${instr} HTTP ${r.status}`); return; }
  rec(`  ✓ ${c.name}: CLOSE ${instr} (${reason})`);
}

// ── act on a parsed signal ───────────────────────────────────────────────────
async function handleSignal(sig) {
  if (sig.id && seen.has(sig.id)) return;                       // idempotency — already done
  if (sig.id) { seen.add(sig.id); }
  expected[sig.instr] = sig.action === 'CLOSE' ? { side: 'FLAT', id: sig.id } : { side: sig.side, slPips: sig.slPips, id: sig.id };
  lastSignalAt = Date.now(); save();
  rec(`SIGNAL ${sig.action} ${sig.instr} ${sig.side || ''} ${sig.slPips ? 'sl=' + sig.slPips + 'p' : ''} id=${sig.id}`);
  if (!armed || killed) { rec(`  (not acted — ${killed ? 'KILLED' : 'DISARMED'})`); return; }
  for (const c of clients) {
    try {
      if (sig.action === 'CLOSE') { await closePos(c, sig.instr, 'engine close'); }
      else { await closePos(c, sig.instr, 'flip'); const nav = await accountNAV(c); await placeOrder(c, sig.instr, sig.side, sizeFor(nav, sig.instr, sig.slPips, c.riskPct), sig.slPips); }
    } catch (e) { rec(`  ‼ ${c.name}: ${sig.instr} ${e.message}`); }
  }
}

// ── parse a [COPY] line ──────────────────────────────────────────────────────
// [COPY] OPEN GBP_USD SHORT sl=30 id=20260629043500
// [COPY] CLOSE GBP_USD id=20260629043500 why=OPPOSITE
function parseCopy(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/\[COPY\]\s+(OPEN|CLOSE)\s+([A-Z]{3}_[A-Z]{3}|XAU_USD|XAG_USD)\s*(SHORT|LONG)?\s*(?:sl=(\d+(?:\.\d+)?))?.*?id=(\S+)/i);
    if (!m) continue;
    out.push({ action: m[1].toUpperCase(), instr: m[2].toUpperCase(), side: m[3] ? m[3].toUpperCase() : null, slPips: m[4] ? +m[4] : 20, id: m[5] });
  }
  return out;
}

// ── Telegram long-poll ───────────────────────────────────────────────────────
async function pollTelegram() {
  if (!TG_TOKEN) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?timeout=25&offset=${tgOffset + 1}`);
    const j = await r.json();
    if (!j.ok) return;
    for (const u of j.result) {
      tgOffset = Math.max(tgOffset, u.update_id);
      const msg = u.message || u.channel_post; if (!msg) continue;
      if (TG_CHAT && String(msg.chat?.id) !== TG_CHAT) continue;  // only our channel
      for (const sig of parseCopy(msg.text || msg.caption || '')) await handleSignal(sig);
    }
    save();
  } catch (e) { rec('telegram poll: ' + e.message); }
}

// ── reconcile: catch missed CLOSES (the key Telegram failure mode) ───────────
async function reconcile() {
  if (!armed || killed || DRY_RUN) return;
  for (const c of clients) {
    for (const instr of Object.keys(expected)) {
      try {
        const exp = expected[instr], net = await netUnits(c, instr);
        if (exp.side === 'FLAT' && net !== 0) { rec(`RECONCILE ${c.name}: ${instr} should be flat but holds ${net} — closing`); await closePos(c, instr, 'reconcile'); }
        else if (exp.side === 'SHORT' && net > 0) { rec(`⚠ RECONCILE ${c.name}: ${instr} expected SHORT, holds LONG — closing wrong side (will not re-open late)`); await closePos(c, instr, 'reconcile wrong side'); }
        else if (exp.side === 'LONG' && net < 0)  { rec(`⚠ RECONCILE ${c.name}: ${instr} expected LONG, holds SHORT — closing wrong side (will not re-open late)`); await closePos(c, instr, 'reconcile wrong side'); }
      } catch (_) {}
    }
  }
  const dow = new Date().getUTCDay();
  if (dow >= 1 && dow <= 5 && Date.now() - lastSignalAt > STALE_MIN * 60000) rec(`⚠ STALE: no engine signal for ${Math.round((Date.now() - lastSignalAt) / 60000)} min`);
}

setInterval(pollTelegram, 1500);
setInterval(reconcile, 30000);

// ── status server ────────────────────────────────────────────────────────────
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const tok = req.headers['x-dash-token'] || u.searchParams.get('t') || '';
  if (u.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
  if (DASH && tok !== DASH) { res.writeHead(401); return res.end('unauthorized'); }
  if (req.method === 'POST' && u.pathname === '/arm')   { armed = true; killed = false; save(); res.writeHead(200); return res.end('armed'); }
  if (req.method === 'POST' && u.pathname === '/disarm'){ armed = false; save(); res.writeHead(200); return res.end('disarmed'); }
  if (req.method === 'POST' && u.pathname === '/flatten-all') { killed = true; armed = false; save(); for (const c of clients) for (const instr of Object.keys(expected)) await closePos(c, instr, 'KILL'); res.writeHead(200); return res.end('flattened + killed'); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ env: ENV, dryRun: DRY_RUN, armed, killed, clients: clients.map((c) => c.name), expected, staleMin: STALE_MIN, lastSignalAgoSec: Math.round((Date.now() - lastSignalAt) / 1000), activity: activity.slice(0, 40) }, null, 2));
}).listen(PORT, () => {
  rec(`OANDA copier up · env=${ENV} · DRY_RUN=${DRY_RUN} · armed=${armed} · clients=${clients.map((c) => c.name).join(',') || 'NONE'}`);
  if (DRY_RUN) rec('DRY_RUN is ON — no real orders will be placed. Set DRY_RUN=0 to go live (practice first).');
});
