#!/usr/bin/env bash
# Pull the latest code and restart. Note: restarting ends games in progress (state is in memory).
set -euo pipefail
cd "$(dirname "$0")/.."
git pull --ff-only
npm ci --omit=dev
pm2 restart deploy/ecosystem.config.cjs --update-env
