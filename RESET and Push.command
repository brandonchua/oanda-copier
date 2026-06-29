#!/bin/bash
cd "$(dirname "$0")"
echo "Resetting git and pushing the copier to GitHub..."
rm -rf .git
git init -q
printf "node_modules/\ncopier_state.json\n.DS_Store\n" > .gitignore
git add -A
git commit -q -m "oanda-copier: telegram relay (dry-run default)"
git branch -M main
git remote add origin https://github.com/brandonchua/oanda-copier.git
echo "Pushing..."
if git push -u origin main; then
  echo ""
  echo "SUCCESS. The repo now has the code. Railway can deploy from it."
else
  echo ""
  echo "Push failed. If it asked for a login, sign in to GitHub and double-click this again."
fi
read -p "Press Return to close."
