'use strict';
// Database schema, in two layers.
//
//  1. LEGACY: the idempotent `CREATE ... IF NOT EXISTS` / try-`ALTER` statements
//     that accumulated while the schema was edited in place. They run on every
//     start and do nothing on an up-to-date database. Frozen: don't add to them.
//  2. MIGRATIONS (migrations.js): every change from now on. Numbered by position,
//     each one runs exactly once per database (PRAGMA user_version), inside a
//     transaction together with the version bump.
const crypto = require('crypto');
const migrations = require('./migrations');

// Content address of an avatar (GET /api/avatar/:hash, profiles.avatar_hash).
const avatarHash = (a) => (a ? crypto.createHash('sha256').update(a).digest('hex').slice(0, 32) : null);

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
    -- an account that has referred_by set — the promoter's 55% ruble cut ledger.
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

  try { db.exec(`ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN verify_code TEXT`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN verify_code_exp INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN reset_code TEXT`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN reset_code_exp INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN contact_email TEXT`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN pending_email TEXT`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN reset_code_exp INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN sapphires INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN login_streak INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE users ADD COLUMN last_login_ymd TEXT`); } catch {}
  // Promoter: admin-flagged affiliate account (set via /api/admin/set-promoter).
  // Earns the 55% ruble purchase commission (referral_payouts) instead of the flat
  // 100-sapphire signup bonus a regular referrer gets — see server.js's
  // /api/verify-email and /api/activate-key referral logic.
  try { db.exec(`ALTER TABLE users ADD COLUMN is_promoter INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Existing rows default to 'funpay' (same as the column default) — every key
  // created before this column existed was a FunPay sapphire pack, so nothing
  // that used to earn referral commission stops earning it.
  try { db.exec(`ALTER TABLE keys ADD COLUMN source TEXT NOT NULL DEFAULT 'funpay'`); } catch {}

  // One-time rename of the old tier vocabulary to the current one — safe to
  // run on every boot, becomes a no-op once every row has the new names.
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

  // avatar_hash: content address for GET /api/avatar/:hash, so friend lists
  // carry a short cacheable URL instead of the whole data URL (up to 200 KB)
  // on every refresh. Backfilled once for profiles saved before the column.
  try { db.exec('ALTER TABLE profiles ADD COLUMN avatar_hash TEXT'); } catch {}
  db.exec('CREATE INDEX IF NOT EXISTS profiles_avatar_hash ON profiles (avatar_hash)');
  {
    const set = db.prepare('UPDATE profiles SET avatar_hash = ? WHERE email = ?');
    for (const r of db.prepare('SELECT email, avatar FROM profiles WHERE avatar IS NOT NULL AND avatar_hash IS NULL').all()) set.run(avatarHash(r.avatar), r.email);
  }

  // Launcher "Notifications" feed + the Discord bot's announcement source
  // (the bot polls /api/notifications and posts anything newer than it has seen).
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);

  // Friends + co-op invites (friends.js). One friendships row per pair with
  // a < b, so "are A and B friends" is a single primary-key lookup either way.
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

  // Public profile id (shown as #123, lets friends add someone without a
  // nickname) and sign-up time. Kept out of userCache/saveUser on purpose:
  // both are written once and never by the upsert. Old accounts get their
  // rowid as id; their created_at stays NULL (never recorded before).
  try { db.exec('ALTER TABLE users ADD COLUMN public_id INTEGER'); } catch {}
  try { db.exec('ALTER TABLE users ADD COLUMN created_at INTEGER'); } catch {}
  db.exec(`
    UPDATE users SET public_id = rowid WHERE public_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS users_public_id ON users (public_id);
  `);

  // Promoter payout details: where the monthly ruble payout goes and on which
  // day of the month. payout_day may change once per 90 days (day_changed_at).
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
    // A rollback to older code: the schema is additive, so carry on.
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
