#!/usr/bin/env bash
# One-shot setup for an Amazon Lightsail Ubuntu 24.04 instance.
# Usage (on the server, from the project folder):
#   sudo bash deploy/setup-lightsail.sh yourdomain.com you@email.com
# Without a domain:  sudo bash deploy/setup-lightsail.sh
# (then the game runs on plain http://<static-ip>)
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_USER="${SUDO_USER:-ubuntu}"

echo "==> Installing Node.js 22, Nginx, Certbot"
apt-get update -y
apt-get install -y ca-certificates curl gnupg nginx sqlite3
if ! command -v node >/dev/null || [[ "$(node -v)" != v22* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
npm install -g pm2

echo "==> Installing app dependencies"
cd "$APP_DIR"
sudo -u "$APP_USER" npm ci --omit=dev

echo "==> Settings (.env)"
if [[ ! -f .env ]]; then
  CODE="$(tr -dc 'a-z0-9' </dev/urandom | head -c 8)"
  printf 'SIGNUP_CODE=%s\nADMIN_USERS=\n' "$CODE" > .env
  chown "$APP_USER" .env
  echo "    Created .env with community signup code: ${CODE}"
fi
sudo -u "$APP_USER" mkdir -p data/backups

echo "==> Starting the game with PM2 (auto-restart + start on boot)"
sudo -u "$APP_USER" pm2 delete dominoes >/dev/null 2>&1 || true
sudo -u "$APP_USER" pm2 start deploy/ecosystem.config.cjs
sudo -u "$APP_USER" pm2 save
env PATH="$PATH" pm2 startup systemd -u "$APP_USER" --hp "/home/$APP_USER" >/dev/null

echo "==> Nightly database backup (03:30, keeps 14 days)"
cat > /etc/cron.d/dominoes-backup <<CRON
30 3 * * * $APP_USER sqlite3 $APP_DIR/data/dominoes.db ".backup '$APP_DIR/data/backups/dominoes-\$(date +\%F).db'" && find $APP_DIR/data/backups -name '*.db' -mtime +14 -delete
CRON

echo "==> Configuring Nginx (with WebSocket upgrade on /ws)"
SERVER_NAME="${DOMAIN:-_}"
sed "s/__SERVER_NAME__/${SERVER_NAME}/" "$APP_DIR/deploy/nginx-dominoes.conf" > /etc/nginx/sites-available/dominoes
ln -sf /etc/nginx/sites-available/dominoes /etc/nginx/sites-enabled/dominoes
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

if [[ -n "$DOMAIN" ]]; then
  echo "==> Getting a free HTTPS certificate for $DOMAIN"
  apt-get install -y certbot python3-certbot-nginx
  if [[ -n "$EMAIL" ]]; then CONTACT=(-m "$EMAIL"); else CONTACT=(--register-unsafely-without-email); fi
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos "${CONTACT[@]}" --redirect
  echo "Done: https://$DOMAIN"
else
  echo "Done: http://$(curl -s https://checkip.amazonaws.com)"
fi
echo
echo "Next: open the site and SIGN UP FIRST — the first account becomes the admin."
echo "Community signup code: $(grep ^SIGNUP_CODE .env | cut -d= -f2)   (change it in .env)"
