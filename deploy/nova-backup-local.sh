#!/bin/bash
# Daily consistent copy of grim.db into /root/nova-server/backups (SQLite online backup, safe while the server runs). Keeps 14.
# Same disk as the server: protects from a bad migration or deploy, NOT from losing the VPS. Off-site copy: deploy/nova-backup.sh (rclone), not set up yet.
set -e
cd /root/nova-server
mkdir -p backups
node -e "require('dotenv').config(); const D=require('better-sqlite3'); new D(process.env.GRIM_DB_PATH||'grim.db',{readonly:true}).backup('backups/daily-'+new Date().toISOString().slice(0,10)+'.db').then(()=>console.log('backup ok'))"
ls -1t backups/daily-*.db | tail -n +15 | xargs -r rm -f
