# OANDA Telegram Copier

A small relay service. It reads the `[COPY]` signal lines your engines post to Telegram and mirrors every open and close onto one or more OANDA accounts, each order protected by a guaranteed stop.

## Read this first

Pointing this at **other people's accounts means you are managing other people's money**, which is regulated activity in essentially every country and usually requires a licence or registration. Get legal advice before it touches real client funds. This software does not make that legal for you.

Telegram is a **fragile transport** for live orders (messages can be late, dropped, duplicated, or out of order). This relay is built defensively to cope, but you must still test it on a demo account before anything real.

## Safe rollout (do not skip)

1. **Dry run.** Deploy with `DRY_RUN=1` (the default). It parses every signal and logs exactly what it *would* do, places nothing. Watch `/` for a few hours and confirm the opens and closes match your engines.
2. **Demo.** Add one OANDA **practice** account, leave `OANDA_ENV` unset, set `DRY_RUN=0`, then `POST /arm`. Confirm trades mirror correctly on the demo account for a few days.
3. **Live, one account.** Only then add a live account and set `OANDA_ENV=live`. Start with one account and a small `RISK_PCT`.

## How the engines signal it (already wired)

This is now built into `control_server.mjs`, so every engine emits it automatically. On each change to its real position, at the end of the tick, the engine announces its desired state as one line:

```
[COPY] OPEN GBP_USD SHORT sl=30 id=GBP_USD-S-1.31986
[COPY] CLOSE GBP_USD id=GBP_USD-flat-1782506128250
```

It announces the net desired state once per change, not separate close-then-open on a flip. That is deliberate: a flip from short to long sends a single OPEN LONG, and the relay closes the short and opens the long atomically on its side, so there is no message-ordering hazard. A partial take does not flatten the engine, so it does not emit a close (the mirror simply rides the full size to the real exit). The `id` is idempotent (keyed to the entry price), so a duplicated or re-polled message never double-fires. Emitted on live engines only; observe-only and paper engines stay silent.

Deploy the engines once for this to take effect. It only adds Telegram lines, it does not change any trading logic.

## Environment variables (you set these in Railway)

Non-secret:
- `OANDA_ENV` — `practice` (default) or `live`. Leave unset until demo passes.
- `DRY_RUN` — `1` (default, no orders) or `0` (live orders).
- `ARM_ON_BOOT` — `1` to start armed (default off — ships disarmed).
- `RISK_PCT` — default risk per trade as a percent of each account NAV (default `0.5`).
- `STALE_MIN` — minutes of Telegram silence before an alert (default `20`).

Secrets (you enter these, never shared with anyone):
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` — the same bot/chat the engines post to.
- `DASH_TOKEN` — protects the status page and the arm/kill endpoints.
- For each account, `CLIENT1_KEY`, `CLIENT1_ACCT` (and optional `CLIENT1_NAME`, `CLIENT1_RISK_PCT`), then `CLIENT2_…`, up to 12.

## Controls

- `GET  /`            — status (env, dryRun, armed, expected state, recent activity). Needs `DASH_TOKEN`.
- `POST /arm`         — start mirroring.
- `POST /disarm`      — stop new mirroring (open trades keep their guaranteed stop).
- `POST /flatten-all` — kill switch: close every position on every account and disarm.

## Safety built in

- Every mirrored order carries a guaranteed stop, so an account is protected at the broker even if this relay crashes.
- Idempotency by signal `id`.
- A reconcile loop every 30s closes any position that should be flat (the missed-close failure mode) and closes a wrong-side position. It deliberately does **not** re-open a missed entry late, since chasing a moved price is worse than skipping it.
- Staleness alert if no signal arrives during the trading week.
- Ships in `DRY_RUN` and disarmed.

## Deploy

New Railway service from this folder (or a new repo containing it). Start command `node copier.mjs`, healthcheck `/health`. Then set the variables above and follow the safe rollout.
