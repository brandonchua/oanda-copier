#!/bin/bash
cd "$(dirname "$0")"
rm -f .git/index.lock
if ! git remote get-url origin >/dev/null 2>&1; then
  echo "No GitHub remote set yet."
  echo "1) Create an EMPTY private repo at github.com (name it: oanda-copier)"
  echo "2) Copy its URL, then run this once in Terminal here:"
  echo "     git remote add origin <PASTE_REPO_URL>"
  echo "3) Double-click this launcher again."
  read -p "Press Return to close."; exit 0
fi
git add -A; git commit -m "oanda-copier update" 2>/dev/null
git branch -M main 2>/dev/null
git push -u origin main && echo "Pushed. Railway will redeploy." || echo "Push failed - check the remote / your GitHub login."
read -p "Press Return to close."
