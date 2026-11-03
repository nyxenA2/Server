#!/bin/bash
# One-time setup of a fresh Ubuntu 24.04 VPS (API + site + coturn). Idempotent: safe to run again.
# Run from the dev PC after the server code is in /root/nova-server (see CLAUDE.md "Развернуть с нуля"):
#   ssh root@VPS 'bash -s' < Server/deploy/bootstrap.sh
# Optional env on the VPS side: TLS_EMAIL=you@example.com (Let's Encrypt notices).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
API=api.grimunlocked.cc
SITE=grimunlocked.cc
DIR=/root/nova-server
IP=$(curl -fsS4 https://api.ipify.org)

apt-get update -qq
apt-get install -y -qq curl ca-certificates rsync nginx coturn certbot python3-certbot-nginx build-essential python3 sqlite3 ufw p7zip-full fail2ban >/dev/null
command -v node >/dev/null && node -v | grep -q '^v22' || { curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1; apt-get install -y -qq nodejs >/dev/null; }
command -v pm2 >/dev/null || npm i -g pm2 >/dev/null 2>&1

# ── server ────────────────────────────────────────────────────────────────────
cd "$DIR"
npm ci --omit=dev 2>&1 | tail -1
mkdir -p storage backups
if [ ! -f .env ]; then
  r() { openssl rand -hex 32; }
  cat > .env <<ENV
PORT=4000
HOST=127.0.0.1
JWT_SECRET=$(r)
ADMIN_SECRET=$(r)
DISCORD_BOT_SECRET=$(r)
BOT_ADMIN_SECRET=$(r)
TURN_SECRET=$(r)
TURN_HOST=$API
PUBLIC_API_URL=https://$API
CORS_ORIGINS=https://$SITE,https://www.$SITE
STORAGE_ACCEL_PREFIX=/_storage
DEBUG_CODES=0
# Mail (registration/reset codes): fill in and run "pm2 restart grim-server --update-env"
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
ENV
  chmod 600 .env
  echo "NEW .env created (fresh secrets). Fill SMTP_* in $DIR/.env"
fi
# nginx (www-data) streams game files from $DIR/storage via X-Accel-Redirect: it must be able to traverse /root (execute only, no listing).
chmod o+x /root
pm2 describe grim-server >/dev/null 2>&1 || pm2 start server.js --name grim-server --time
pm2 save >/dev/null
pm2 startup systemd -u root --hp /root 2>&1 | tail -1 >/dev/null || true

# ── coturn ────────────────────────────────────────────────────────────────────
TURN_SECRET=$(grep '^TURN_SECRET=' .env | cut -d= -f2)
sed -e "s|<VPS_IP>|$IP|g" -e "s|<TURN_SECRET from Server/.env>|$TURN_SECRET|" "$DIR/deploy/turnserver.conf" > /etc/turnserver.conf
touch /var/log/turnserver.log && chown turnserver: /var/log/turnserver.log 2>/dev/null || true
systemctl enable --now coturn >/dev/null 2>&1
systemctl restart coturn

# ── nginx ─────────────────────────────────────────────────────────────────────
mkdir -p /var/www/$SITE
rm -f /etc/nginx/sites-enabled/default
cp "$DIR/deploy/nginx-nova.conf" /etc/nginx/conf.d/nova.conf
# Ubuntu's 768 connections per worker run out first under a flood (a proxied request holds two).
sed -i 's/worker_connections [0-9]*;/worker_connections 8192;/' /etc/nginx/nginx.conf
grep -q '^worker_rlimit_nofile' /etc/nginx/nginx.conf || sed -i '1i worker_rlimit_nofile 32768;' /etc/nginx/nginx.conf
nginx -t && systemctl reload nginx

# ── TLS: only for names that already point at this machine ────────────────────
pointsHere() { [ "$(getent ahostsv4 "$1" | awk 'NR==1{print $1}')" = "$IP" ]; }
MAIL=--register-unsafely-without-email; [ -n "${TLS_EMAIL:-}" ] && MAIL="-m $TLS_EMAIL"
for d in $API $SITE; do
  if pointsHere $d; then
    names="-d $d"; [ $d = $SITE ] && pointsHere www.$SITE && names="$names -d www.$SITE"
    certbot --nginx $names --non-interactive --agree-tos --redirect $MAIL >/dev/null 2>&1       && echo "TLS ok: $d" || echo "TLS FAILED: $d (see: certbot certificates)"
  else
    echo "TLS skipped: $d does not resolve to $IP yet (DNS only, no proxy); run this script again later"
  fi
done

# ── firewall: SSH first, so enabling it cannot lock us out ────────────────────
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw allow 3478/udp >/dev/null; ufw allow 3478/tcp >/dev/null
ufw allow 27961/udp >/dev/null
ufw allow 49152:51151/udp >/dev/null
ufw --force enable >/dev/null
systemctl enable --now fail2ban >/dev/null 2>&1 || true # sshd brute-force bans (defaults); SSH key-only login is the owner's call

sleep 2
echo "health: $(curl -s -m 5 http://127.0.0.1:4000/api/health)"
