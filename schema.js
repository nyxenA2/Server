'use strict';
// Two layers: LEGACY idempotent statements (frozen, don't add),
// then MIGRATIONS (migrations.js), run once each per PRAGMA user_version.
const crypto = require('crypto');
const migrations = require('./migrations');

// Content address of an avatar (GET /api/avatar/:hash, profiles.avatar_hash).
const avatarHash = (a) => (a ? crypto.createHash('sha256').update(a).digest('hex').slice(0, 32) : null);

// Idempotent ADD COLUMN; other errors throw.
function addColumn(db, table, columnDef) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`); }
  catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
}

function applyLegacySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      email                  TEXT PRIMARY KEY,
      password               TEXT NOT NULL,
      hwid                   TEXT NOT NULL UNIQUE,
      tier                   TEXT NOT NULL DEFAULT 'FREE',
      last_cycle_start       INTEGER NOT NULL DEFAULT 0,
      activations_this_cycle INTEGER NOT NULL DEFAULT 0,
      extra_activations      INTEGER NOT NULL DEFAULT 0,
      exp_date               INTEGER,
      referral_code          TEXT UNIQUE,
      referred_by            TEXT,
      secret_word_hash       TEXT
    );
    CREATE TABLE IF NOT EXISTS keys (
      code        TEXT PRIMARY KEY,
      type        TEXT NOT NULL,
      reward_type TEXT,
      tier        TEXT,
      cycles      INTEGER DEFAULT 1,
      used        INTEGER NOT NULL DEFAULT 0,
      used_by     TEXT NOT NULL DEFAULT '[]',
      source      TEXT NOT NULL DEFAULT 'funpay'
    );
    CREATE TABLE IF NOT EXISTS game_activations (
      game_id   TEXT PRIMARY KEY,
      game_name TEXT NOT NULL,
      count     INTEGER NOT NULL DEFAULT 0
    );
    -- Persisted versions of what used to be plain in-memory Maps in server.js — they survive
    -- restarts/crashes now, and would stay consistent if the server is ever run as >1 process.
    -- Per-account activation history, so the website profile can list which
    -- games this account activated (the launcher only keeps that locally).
    -- Only covers activations made after this table existed.
    CREATE TABLE IF NOT EXISTS user_activations (
      email        TEXT NOT NULL,
      game_id      TEXT NOT NULL,
      game_name    TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      is_permanent INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (email, game_id)
    );
    CREATE TABLE IF NOT EXISTS login_fails (
      email TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS code_fails (
      email TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS used_download_tokens (
      nonce      TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    -- Steam genre ids (kept to the launcher's filter set), JSON array.
    CREATE TABLE IF NOT EXISTS steam_genre_cache (
      game_id    TEXT PRIMARY KEY,
      genres     TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS steam_desc_cache (
      game_id     TEXT PRIMARY KEY,
      description TEXT,
      updated_at  INTEGER NOT NULL DEFAULT 0
    );
    -- Sapphire-paid temporary access to a gated (unique/adult/exclusive) game,
    -- independent of tier and activation quota. expires_at is extended (not
    -- replaced) by a repeat rental of the same game while still active — same
    -- stacking rule as a tier_upgrade key.
    CREATE TABLE IF NOT EXISTS game_rentals (
      email      TEXT NOT NULL,
      game_id    TEXT NOT NULL,
      game_name  TEXT NOT NULL,
      section    TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (email, game_id)
    );
    -- Confirmed Discord account link: one Discord user <-> one Nova Launcher
    -- account, used to sync a tier role and answer /profile.
    CREATE TABLE IF NOT EXISTS discord_links (
      discord_id TEXT PRIMARY KEY,
      email      TEXT NOT NULL,
      linked_at  INTEGER NOT NULL
    );
    -- Pending /link email-verification code, one per Discord user at a time.
    CREATE TABLE IF NOT EXISTS discord_link_codes (
      discord_id TEXT PRIMARY KEY,
      email      TEXT NOT NULL,
      code       TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- One row per sapphire promo code (100/250/500, sold on FunPay) redeemed by
    -- an account that has referred_by set — the referrer's 55% ruble cut ledger.
    -- Written atomically with the redemption itself (see activateKeyTx) so a
    -- crash mid-write can never credit the commission without recording it,
    -- or vice versa.
    CREATE TABLE IF NOT EXISTS referral_payouts (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      referrer_email TEXT NOT NULL,
      referred_email TEXT NOT NULL,
      sapphires      INTEGER NOT NULL,
      commission     INTEGER NOT NULL,
      key_code       TEXT,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_referral_payouts_referrer ON referral_payouts(referrer_email, created_at DESC);

    -- Launcher profile customization (/api/profile). nickname_lc keeps
    -- nicknames unique regardless of case. avatar is 'preset:<n>' or a small
    -- data:image URL, banner is 'gradient:<n>' or 'game:<appid>'.
    CREATE TABLE IF NOT EXISTS profiles (
      email       TEXT PRIMARY KEY,
      nickname    TEXT,
      nickname_lc TEXT UNIQUE,
      avatar      TEXT,
      banner      TEXT,
      accent      TEXT,
      updated_at  INTEGER NOT NULL
    );
  `);

  addColumn(db, 'users', 'email_verified INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'verify_code TEXT');
  addColumn(db, 'users', 'verify_code_exp INTEGER');
  addColumn(db, 'users', 'reset_code TEXT');
  addColumn(db, 'users', 'reset_code_exp INTEGER');
  addColumn(db, 'users', 'contact_email TEXT');
  addColumn(db, 'users', 'pending_email TEXT');
  addColumn(db, 'users', 'token_version INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'sapphires INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'login_streak INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'last_login_ymd TEXT');
  // Promoter: admin-flagged affiliate account (/api/admin/set-promoter).
  addColumn(db, 'users', 'is_promoter INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'user_activations', 'is_permanent INTEGER NOT NULL DEFAULT 0');
  // Old keys were all FunPay packs: default keeps their commission.
  addColumn(db, 'keys', "source TEXT NOT NULL DEFAULT 'funpay'");

  // One-time tier rename; no-op afterwards.
  db.exec(`
    UPDATE users SET tier = CASE tier
      WHEN 'IRON' THEN 'FREE' WHEN 'SILVER' THEN 'VIP'
      WHEN 'GOLD' THEN 'PRO'  WHEN 'DIAMOND' THEN 'MAX' ELSE tier END
    WHERE tier IN ('IRON', 'SILVER', 'GOLD', 'DIAMOND');
    UPDATE keys SET tier = CASE tier
      WHEN 'IRON' THEN 'FREE' WHEN 'SILVER' THEN 'VIP'
      WHEN 'GOLD' THEN 'PRO'  WHEN 'DIAMOND' THEN 'MAX' ELSE tier END
    WHERE tier IN ('IRON', 'SILVER', 'GOLD', 'DIAMOND');
  `);

  db.exec('CREATE INDEX IF NOT EXISTS discord_links_email ON discord_links (email)');

  // avatar_hash: short cacheable URL for friend lists, backfilled once.
  addColumn(db, 'profiles', 'avatar_hash TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS profiles_avatar_hash ON profiles (avatar_hash)');
  {
    const set = db.prepare('UPDATE profiles SET avatar_hash = ? WHERE email = ?');
    for (const r of db.prepare('SELECT email, avatar FROM profiles WHERE avatar IS NOT NULL AND avatar_hash IS NULL').all()) set.run(avatarHash(r.avatar), r.email);
  }

  // Launcher notifications feed + Discord bot announcement source.
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);

  // Friends + co-op invites; one friendships row per pair (a < b).
  db.exec(`
    CREATE TABLE IF NOT EXISTS friendships (
      a            TEXT NOT NULL,
      b            TEXT NOT NULL,
      status       TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (a, b)
    );
    CREATE INDEX IF NOT EXISTS friendships_b ON friendships (b);
    CREATE TABLE IF NOT EXISTS friend_blocks (
      blocker    TEXT NOT NULL,
      blocked    TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (blocker, blocked)
    );
    CREATE TABLE IF NOT EXISTS coop_sessions (
      id         TEXT PRIMARY KEY,
      token      INTEGER NOT NULL,
      game       TEXT NOT NULL,
      host       TEXT NOT NULL,
      guest      TEXT NOT NULL,
      state      TEXT NOT NULL,
      video_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  // Public profile id (#123) and sign-up time, written once; old accounts use rowid.
  addColumn(db, 'users', 'public_id INTEGER');
  addColumn(db, 'users', 'created_at INTEGER');
  db.exec(`
    UPDATE users SET public_id = rowid WHERE public_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS users_public_id ON users (public_id);
  `);

  // Promoter payout details; payout_day changes once per 90 days.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payout_settings (
      email          TEXT PRIMARY KEY,
      bank           TEXT NOT NULL,
      account        TEXT NOT NULL,
      payout_day     INTEGER NOT NULL,
      day_changed_at INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
  `);
}

function runMigrations(db, list) {
  const current = db.pragma('user_version', { simple: true });
  if (current > list.length) {
    // Rollback to older code is fine: schema is additive.
    console.warn(`[DB] schema version ${current} is newer than this code knows (${list.length})`);
    return;
  }
  for (let v = current; v < list.length; v++) {
    db.transaction(() => {
      list[v].up(db);
      db.pragma(`user_version = ${v + 1}`);
    })();
    console.log(`[DB] migration ${v + 1} applied: ${list[v].name}`);
  }
}

function applySchema(db, list = migrations) {
  applyLegacySchema(db);
  runMigrations(db, list);
}

module.exports = { applySchema, runMigrations, avatarHash };
