#!/usr/bin/env bash
# Safe update: checks nobody is mid-game, backs up the database, pulls the new version and restarts.
# Your members, ratings and games are kept (they live in data/dominoes.db, which updates never replace).
# Usage:  cd ~/dominoes-repo && bash deploy/update.sh        (add --yes to skip the question)
set -uo pipefail
cd "$(dirname "$0")/.."

# 1. Is anyone playing right now?
LIVE="$(curl -s --max-time 3 http://127.0.0.1:3000/api/internal/live || true)"
PLAYING="$(echo "$LIVE" | sed -n 's/.*"playing":\([0-9]*\).*/\1/p')"
ONLINE="$(echo "$LIVE" | sed -n 's/.*"online":\([0-9]*\).*/\1/p')"
if [[ -n "$PLAYING" && "$PLAYING" != "0" && "${1:-}" != "--yes" ]]; then
  echo "⚠️  $PLAYING game(s) are being played right now ($ONLINE people online)."
  echo "    Updating restarts the game for ~2 seconds and those games would end."
  read -r -p "    Update anyway? (y/N) " ans
  [[ "$ans" =~ ^[Yy]$ ]] || { echo "OK — nothing changed. Try again when the games are over."; exit 0; }
fi

# 2. Back up the database (keeps the last 20 update backups)
mkdir -p data/backups
if [[ -f data/dominoes.db ]]; then
  STAMP="$(date +%F-%H%M%S)"
  if sqlite3 data/dominoes.db ".backup 'data/backups/before-update-$STAMP.db'"; then
    echo "✓ Database backed up: data/backups/before-update-$STAMP.db"
  else
    echo "✗ Backup failed — stopping so nothing is put at risk."; exit 1
  fi
  ls -1t data/backups/before-update-*.db 2>/dev/null | tail -n +21 | xargs -r rm -f
fi

# 3. Get the new version and restart
git pull --ff-only || { echo "✗ Could not download the update (nothing was changed)."; exit 1; }
npm ci --omit=dev --no-audit --no-fund || { echo "✗ Install failed (the running game was not touched)."; exit 1; }
pm2 restart deploy/ecosystem.config.cjs --update-env
sleep 2
if curl -s --max-time 5 http://127.0.0.1:3000/api/me >/dev/null; then
  echo "✓ Updated and running. Members: $(sqlite3 data/dominoes.db 'SELECT COUNT(*) FROM users' 2>/dev/null || echo '?')"
else
  echo "✗ The game didn't answer after the restart. Run: pm2 logs dominoes --lines 30   (and send a screenshot)"
fi
