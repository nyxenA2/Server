#!/bin/bash
# Nightly encrypted offsite backup to Google Drive (remote gcrypt, see /root/.config/rclone/rclone.conf).
# Contents: consistent DB copy, games.js (the VPS is its source of truth), .env, update manifest, coturn config.
# Not included: storage/ (game files, 3+ GB, re-uploadable from the dev PC).
set -euo pipefail
cd /root/nova-server
D=$(date +%Y%m%d)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
sqlite3 grim.db ".backup $T/grim.db"
[ "$(sqlite3 "$T/grim.db" 'PRAGMA integrity_check')" = "ok" ]
for f in games.js .env update-manifest.json; do [ -f "$f" ] && cp "$f" "$T/"; done
cp /etc/turnserver.conf "$T/"
FILES=$(cd "$T" && ls -A | grep -v '\.tgz$')
echo "$FILES" | grep -qx '.env' || { echo "backup: .env missing" >&2; exit 1; }
tar czf "$T/nova-$D.tgz" -C "$T" $FILES
rclone copyto "$T/nova-$D.tgz" "gcrypt:nova-$D.tgz"
rclone delete gcrypt: --min-age 30d
echo "$(date -Is) backup ok nova-$D.tgz $(du -h "$T/nova-$D.tgz" | cut -f1)"
