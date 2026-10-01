'use strict';
const Database = require('better-sqlite3');
const path     = require('path');
const fs       = require('fs');
const crypto   = require('crypto');
const DB_FILE = process.env.GRIM_DB_PATH || path.join(__dirname, 'grim.db');
const db      = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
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
  -- an account that has referred_by set — the referrer's 40% cut ledger.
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
// Earns the 25% purchase commission (referral_payouts) instead of the flat
// 25-sapphire signup bonus a regular referrer gets — see server.js's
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

const userCache = new Map();
const hwidIndex = new Map();

function _rowToUser(row) {
  return {
    email:                  row.email,
    password:               row.password,
    hwid:                   row.hwid,
    tier:                   row.tier,
    last_cycle_start:       row.last_cycle_start,
    activations_this_cycle: row.activations_this_cycle,
    extra_activations:      row.extra_activations,
    exp_date:               row.exp_date ?? null,
    referral_code:          row.referral_code ?? null,
    referred_by:            row.referred_by ?? null,
    secret_word_hash:       row.secret_word_hash ?? null,
    email_verified:         row.email_verified ?? 0,
    verify_code:            row.verify_code ?? null,
    verify_code_exp:        row.verify_code_exp ?? null,
    reset_code:             row.reset_code ?? null,
    reset_code_exp:         row.reset_code_exp ?? null,
    contact_email:          row.contact_email ?? null,
    pending_email:          row.pending_email ?? null,
    token_version:          row.token_version ?? 0,
    sapphires:              row.sapphires ?? 0,
    login_streak:           row.login_streak ?? 0,
    last_login_ymd:         row.last_login_ymd ?? null,
    is_promoter:            row.is_promoter ?? 0,
  };
}

function _loadCache() {
  const rows = db.prepare('SELECT * FROM users').all();
  for (const row of rows) {
    const u = _rowToUser(row);
    userCache.set(u.email, u);
    hwidIndex.set(u.hwid, u.email);
  }
  console.log(`[DB] Загружено ${userCache.size} пользователей в кэш`);
}

const stmtUpsertUser = db.prepare(`
  INSERT INTO users
    (email, password, hwid, tier, last_cycle_start, activations_this_cycle,
     extra_activations, exp_date, referral_code, referred_by, secret_word_hash,
     email_verified, verify_code, verify_code_exp, reset_code, reset_code_exp,
     contact_email, pending_email, token_version, sapphires, login_streak, last_login_ymd, is_promoter)
  VALUES
    (@email, @password, @hwid, @tier, @last_cycle_start, @activations_this_cycle,
     @extra_activations, @exp_date, @referral_code, @referred_by, @secret_word_hash,
     @email_verified, @verify_code, @verify_code_exp, @reset_code, @reset_code_exp,
     @contact_email, @pending_email, @token_version, @sapphires, @login_streak, @last_login_ymd, @is_promoter)
  ON CONFLICT(email) DO UPDATE SET
    password               = excluded.password,
    hwid                   = excluded.hwid,
    tier                   = excluded.tier,
    last_cycle_start       = excluded.last_cycle_start,
    activations_this_cycle = excluded.activations_this_cycle,
    extra_activations      = excluded.extra_activations,
    exp_date               = excluded.exp_date,
    referral_code          = excluded.referral_code,
    referred_by            = excluded.referred_by,
    secret_word_hash       = excluded.secret_word_hash,
    email_verified         = excluded.email_verified,
    verify_code            = excluded.verify_code,
    verify_code_exp        = excluded.verify_code_exp,
    reset_code             = excluded.reset_code,
    reset_code_exp         = excluded.reset_code_exp,
    contact_email          = excluded.contact_email,
    pending_email          = excluded.pending_email,
    token_version          = excluded.token_version,
    sapphires              = excluded.sapphires,
    login_streak           = excluded.login_streak,
    last_login_ymd         = excluded.last_login_ymd,
    is_promoter            = excluded.is_promoter
`);

const stmtGetKey     = db.prepare('SELECT * FROM keys WHERE code = ?');
const stmtGetAllKeys = db.prepare('SELECT * FROM keys');
const stmtUpsertKey  = db.prepare(`
  INSERT INTO keys (code, type, reward_type, tier, cycles, used, used_by, source)
  VALUES (@code, @type, @reward_type, @tier, @cycles, @used, @used_by, @source)
  ON CONFLICT(code) DO UPDATE SET
    type        = excluded.type,
    reward_type = excluded.reward_type,
    tier        = excluded.tier,
    cycles      = excluded.cycles,
    used        = excluded.used,
    used_by     = excluded.used_by,
    source      = excluded.source
`);

function getUserByEmail(email)       { return userCache.get(email) ?? null; }
function getEmailByHwid(hwid)        { const e = hwidIndex.get(hwid); return e ? getUserByEmail(e) : null; }
function getUserByReferralCode(code) { for (const u of userCache.values()) if (u.referral_code === code) return u; return null; }
function isReferralCodeTaken(code)   { return getUserByReferralCode(code) !== null; }

function getUserByAnyEmail(email) {
  const lower = String(email).trim().toLowerCase();

  const direct = userCache.get(lower) ?? userCache.get(email);
  if (direct) return direct;

  for (const u of userCache.values()) {
    if (u.contact_email && u.contact_email.toLowerCase() === lower) return u;
  }
  return null;
}

function saveUser(userObj) {
  const existing = userCache.get(userObj.email) ?? {};
  const merged   = { ...existing, ...userObj };
  userCache.set(merged.email, merged);
  hwidIndex.set(merged.hwid, merged.email);
  stmtUpsertUser.run({
    email:                  merged.email,
    password:               merged.password,
    hwid:                   merged.hwid,
    tier:                   merged.tier,
    last_cycle_start:       merged.last_cycle_start,
    activations_this_cycle: merged.activations_this_cycle,
    extra_activations:      merged.extra_activations,
    exp_date:               merged.exp_date ?? null,
    referral_code:          merged.referral_code ?? null,
    referred_by:            merged.referred_by ?? null,
    secret_word_hash:       merged.secret_word_hash ?? null,
    email_verified:         merged.email_verified ?? 0,
    verify_code:            merged.verify_code ?? null,
    verify_code_exp:        merged.verify_code_exp ?? null,
    reset_code:             merged.reset_code ?? null,
    reset_code_exp:         merged.reset_code_exp ?? null,
    contact_email:          merged.contact_email ?? null,
    pending_email:          merged.pending_email ?? null,
    token_version:          merged.token_version ?? 0,
    sapphires:              merged.sapphires ?? 0,
    login_streak:           merged.login_streak ?? 0,
    last_login_ymd:         merged.last_login_ymd ?? null,
    is_promoter:            merged.is_promoter ?? 0,
  });
  return merged;
}

// Moves an account to another hwid, dropping its old index entry (saveUser
// only ever adds one). Used for accounts that haven't verified their email
// yet: those don't own their hardware until they do.
function rebindHwid(email, hwid) {
  const user = userCache.get(email);
  if (!user) return null;
  hwidIndex.delete(user.hwid);
  return saveUser({ ...user, hwid });
}

function createUser(data) {
  if (userCache.has(data.email)) throw new Error('EMAIL_EXISTS');
  if (hwidIndex.has(data.hwid))  throw new Error('HWID_EXISTS');
  return saveUser({
    email:                  data.email,
    password:               data.password,
    hwid:                   data.hwid,
    tier:                   'FREE',
    last_cycle_start:       Date.now(),
    activations_this_cycle: 0,
    extra_activations:      0,
    exp_date:               null,
    referral_code:          null,
    referred_by:            data.referred_by ?? null,
    secret_word_hash:       null,
    email_verified:         0,
    verify_code:            null,
    verify_code_exp:        null,
    reset_code:             null,
    reset_code_exp:         null,
    sapphires:              0,
    login_streak:           0,
    last_login_ymd:         null,
  });
}

function addSapphires(email, amount) {
  const user = userCache.get(email);
  if (!user) return null;
  return saveUser({ ...user, sapphires: (user.sapphires || 0) + amount });
}

// Awards the daily-login sapphire streak (day 1 = 1 sapphire, day 2 = 2, ...
// day 7 = 7, then the streak resets to 0 and starts over from 1). At most
// one award per calendar UTC day, tracked by `last_login_ymd` so calling
// this repeatedly the same day is a harmless no-op.
function claimDailyLogin(email) {
  const user = userCache.get(email);
  if (!user) return null;

  const today = new Date().toISOString().slice(0, 10);
  if (user.last_login_ymd === today) {
    return { awarded: 0, streak: user.login_streak || 0, sapphires: user.sapphires || 0, alreadyClaimed: true };
  }

  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const consecutive = user.last_login_ymd === yesterday;
  const streak = consecutive ? (user.login_streak || 0) + 1 : 1;
  const awarded = streak;

  const updated = saveUser({
    ...user,
    sapphires:      (user.sapphires || 0) + awarded,
    login_streak:   streak >= 7 ? 0 : streak,
    last_login_ymd: today,
  });
  return { awarded, streak, sapphires: updated.sapphires, alreadyClaimed: false };
}

function countReferralUsers(referralCode) {
  if (!referralCode) return 0;
  let count = 0;
  for (const u of userCache.values()) if (u.referred_by === referralCode) count++;
  return count;
}

function getAllUsers() { return Array.from(userCache.values()); }

// Hard-deletes an account and everything keyed by its email, returning the
// removed rows so the caller can write a backup first. referral_payouts is
// kept on purpose — it's a promoter's money ledger, not the user's data.
const deleteUserTx = db.transaction((email) => {
  const backup = {
    user:          db.prepare('SELECT * FROM users WHERE email = ?').get(email),
    profile:       db.prepare('SELECT * FROM profiles WHERE email = ?').get(email) ?? null,
    rentals:       db.prepare('SELECT * FROM game_rentals WHERE email = ?').all(email),
    discord_links: db.prepare('SELECT * FROM discord_links WHERE email = ?').all(email),
  };
  if (!backup.user) return null;
  for (const table of ['users', 'profiles', 'game_rentals', 'user_activations', 'discord_links', 'discord_link_codes', 'login_fails', 'code_fails']) {
    db.prepare(`DELETE FROM ${table} WHERE email = ?`).run(email);
  }
  return backup;
});

function deleteUser(email) {
  const backup = deleteUserTx(email);
  if (!backup) return null;
  userCache.delete(email);
  hwidIndex.delete(backup.user.hwid);
  return backup;
}

function resetAllActivationCycles() {
  const now = Date.now();
  let count = 0;
  for (const u of userCache.values()) {
    saveUser({ ...u, activations_this_cycle: 0, last_cycle_start: now });
    count++;
  }
  return count;
}

// "История приглашений" for a regular (non-promoter) referrer — who they
// referred and whether that account has verified (the point where the
// referrer's flat 25-sapphire bonus fired). No money figures in here, unlike
// referral_payouts — regular referrers don't earn a purchase commission.
function getReferredUsers(referralCode) {
  if (!referralCode) return [];
  const out = [];
  for (const u of userCache.values()) {
    if (u.referred_by === referralCode) out.push({ email: u.email, email_verified: u.email_verified === 1 });
  }
  return out;
}

function getKey(code) {
  if (!code) return null;
  const row = stmtGetKey.get(String(code).trim().toUpperCase());
  if (!row) return null;
  return {
    code:        row.code,
    type:        row.type,
    reward_type: row.reward_type,
    tier:        row.tier,
    cycles:      row.cycles,
    used:        row.used === 1,
    used_by:     JSON.parse(row.used_by || '[]'),
    source:      row.source ?? 'funpay',
  };
}

function saveKey(keyObj) {
  stmtUpsertKey.run({
    code:        String(keyObj.code).trim().toUpperCase(),
    type:        keyObj.type,
    reward_type: keyObj.reward_type ?? null,
    tier:        keyObj.tier ?? null,
    cycles:      keyObj.cycles ?? 1,
    used:        keyObj.used ? 1 : 0,
    used_by:     JSON.stringify(Array.isArray(keyObj.used_by) ? keyObj.used_by : []),
    source:      keyObj.source ?? 'funpay',
  });
}

function getAllKeys() {
  return stmtGetAllKeys.all().map(row => ({
    code:        row.code,
    type:        row.type,
    reward_type: row.reward_type,
    tier:        row.tier,
    cycles:      row.cycles,
    used:        row.used === 1,
    used_by:     JSON.parse(row.used_by || '[]'),
    source:      row.source ?? 'funpay',
  }));
}

const LEGACY_TIER_RENAME = { IRON: 'FREE', SILVER: 'VIP', GOLD: 'PRO', DIAMOND: 'MAX' };
function normalizeTier(tier) {
  const t = String(tier || 'FREE').toUpperCase();
  return LEGACY_TIER_RENAME[t] ?? t;
}

function migrateFromJson(jsonPath) {
  if (!fs.existsSync(jsonPath)) return;
  if (userCache.size > 0) { console.log('[DB] Кэш не пустой, пропускаем миграцию JSON'); return; }
  console.log('[DB] Мигрируем users.json → SQLite...');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); }
  catch (e) { console.error('[DB] Не удалось прочитать users.json:', e.message); return; }
  const insertMany = db.transaction((users) => {
    for (const u of users) {
      try {
        saveUser({
          email: u.email, password: u.password, hwid: u.hwid,
          tier: normalizeTier(u.tier),
          last_cycle_start: u.last_cycle_start || Date.now(),
          activations_this_cycle: u.activations_this_cycle || 0,
          extra_activations: u.extra_activations || 0,
          exp_date: u.exp_date ?? null,
          referral_code: u.referral_code ?? null,
          referred_by: u.referred_by ?? null,
          secret_word_hash: u.secret_word_hash ?? null,
          email_verified: u.email_verified ?? 0,
          verify_code: null, verify_code_exp: null,
          reset_code: null, reset_code_exp: null,
        });
      } catch (e) { console.warn(`[DB] Пропущен пользователь ${u.email}: ${e.message}`); }
    }
  });
  insertMany(raw);
  fs.renameSync(jsonPath, jsonPath + '.bak');
  console.log(`[DB] Миграция завершена. ${userCache.size} пользователей.`);
}

function migrateKeysFromJson(jsonPath) {
  if (!fs.existsSync(jsonPath)) return;
  console.log('[DB] Мигрируем keys.json → SQLite...');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); }
  catch (e) { console.error('[DB] Не удалось прочитать keys.json:', e.message); return; }
  if (!Array.isArray(raw)) { console.error('[DB] keys.json не является массивом'); return; }
  const insertMany = db.transaction((keys) => {
    let imported = 0;
    for (const k of keys) {
      try {
        const code = String(k.code || '').trim().toUpperCase();
        if (!code) continue;
        stmtUpsertKey.run({
          code, type: k.type || 'tier_upgrade',
          reward_type: k.reward_type ?? null, tier: k.tier ? normalizeTier(k.tier) : null,
          cycles: k.cycles ?? 1, used: k.used ? 1 : 0,
          used_by: JSON.stringify(Array.isArray(k.used_by) ? k.used_by : []),
          source: k.source ?? 'funpay',
        });
        imported++;
      } catch (e) { console.warn(`[DB] Ключ пропущен (${k.code}): ${e.message}`); }
    }
    console.log(`[DB] Миграция ключей завершена: ${imported} ключей`);
  });
  insertMany(raw);
  fs.renameSync(jsonPath, jsonPath + '.bak');
}

function init(jsonMigrationPath) {
  if (jsonMigrationPath) migrateFromJson(jsonMigrationPath);
  if (jsonMigrationPath) {
    const keysJsonPath = path.join(path.dirname(jsonMigrationPath), 'keys.json');
    migrateKeysFromJson(keysJsonPath);
  }
  _loadCache();
}

function recordGameActivation(gameId, gameName) {
  db.prepare(`
    INSERT INTO game_activations (game_id, game_name, count) VALUES (?, ?, 1)
    ON CONFLICT(game_id) DO UPDATE SET count = count + 1, game_name = excluded.game_name
  `).run(String(gameId), String(gameName));
}

function recordUserActivation(email, gameId, gameName) {
  db.prepare(`
    INSERT INTO user_activations (email, game_id, game_name, activated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(email, game_id) DO UPDATE SET game_name = excluded.game_name, activated_at = excluded.activated_at
  `).run(email, String(gameId), String(gameName), Date.now());
}

// Mirrors the launcher's local library (oldest first) into user_activations:
// games no longer in it are dropped, new ones are added after the existing
// ones, already-known ones keep their original date.
const syncUserLibraryTx = db.transaction((email, games) => {
  const keep = new Set(games.map((g) => g.id));
  const existing = db.prepare('SELECT game_id FROM user_activations WHERE email = ?').all(email);
  const del = db.prepare('DELETE FROM user_activations WHERE email = ? AND game_id = ?');
  for (const r of existing) if (!keep.has(r.game_id)) del.run(email, r.game_id);
  const ins = db.prepare(`
    INSERT INTO user_activations (email, game_id, game_name, activated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(email, game_id) DO UPDATE SET game_name = excluded.game_name
  `);
  const base = Date.now() - games.length;
  games.forEach((g, i) => ins.run(email, g.id, g.name, base + i));
});
function syncUserLibrary(email, games) { syncUserLibraryTx(email, games); }

function getUserActivations(email, limit = 100) {
  return db.prepare('SELECT game_id, game_name, activated_at FROM user_activations WHERE email = ? ORDER BY activated_at DESC LIMIT ?').all(email, limit);
}

function getTopGames(limit = 5) {
  return db.prepare('SELECT game_id, game_name, count FROM game_activations ORDER BY count DESC LIMIT ?').all(limit);
}

const stmtInsertReferralPayout = db.prepare(`
  INSERT INTO referral_payouts (referrer_email, referred_email, sapphires, commission, key_code, created_at)
  VALUES (@referrer_email, @referred_email, @sapphires, @commission, @key_code, @created_at)
`);
const stmtGetReferralPayouts = db.prepare(`
  SELECT referred_email, sapphires, commission, key_code, created_at
  FROM referral_payouts WHERE referrer_email = ? ORDER BY created_at DESC LIMIT ?
`);
const stmtSumReferralCommission = db.prepare(`
  SELECT COALESCE(SUM(commission), 0) AS total FROM referral_payouts WHERE referrer_email = ?
`);

function getReferralPayouts(referrerEmail, limit = 200) {
  return stmtGetReferralPayouts.all(referrerEmail, limit);
}
function getReferralEarnings(referrerEmail) {
  return stmtSumReferralCommission.get(referrerEmail).total;
}

// `payout`, when present, credits the referrer's 40% cut and logs it in the
// same transaction as the redemption — see the referral_payouts comment above.
const activateKeyTx = db.transaction((userObj, keyObj, payout) => {
  const savedUser = saveUser(userObj);
  saveKey(keyObj);
  if (payout) {
    const referrer = getUserByEmail(payout.referrer_email);
    if (referrer) saveUser({ ...referrer, sapphires: (referrer.sapphires || 0) + payout.commission });
    stmtInsertReferralPayout.run({
      referrer_email: payout.referrer_email,
      referred_email: payout.referred_email,
      sapphires: payout.sapphires,
      commission: payout.commission,
      key_code: payout.key_code ?? null,
      created_at: Date.now(),
    });
  }
  return savedUser;
});

const stmtGetLoginFail   = db.prepare('SELECT count, until FROM login_fails WHERE email = ?');
const stmtUpsertLoginFail = db.prepare(`
  INSERT INTO login_fails (email, count, until) VALUES (@email, @count, @until)
  ON CONFLICT(email) DO UPDATE SET count = excluded.count, until = excluded.until
`);
const stmtDeleteLoginFail = db.prepare('DELETE FROM login_fails WHERE email = ?');

function loginLocked(email) {
  const r = stmtGetLoginFail.get(email);
  return !!(r && r.until > Date.now());
}
function noteLoginFail(email, max = 8, lockMs = 15 * 60 * 1000) {
  const r = stmtGetLoginFail.get(email) || { count: 0, until: 0 };
  let count = r.count + 1;
  let until = r.until;
  if (count >= max) { until = Date.now() + lockMs; count = 0; }
  stmtUpsertLoginFail.run({ email, count, until });
}
function clearLoginFail(email) { stmtDeleteLoginFail.run(email); }

const stmtGetCodeFail    = db.prepare('SELECT count FROM code_fails WHERE email = ?');
const stmtUpsertCodeFail = db.prepare(`
  INSERT INTO code_fails (email, count) VALUES (@email, @count)
  ON CONFLICT(email) DO UPDATE SET count = excluded.count
`);
const stmtDeleteCodeFail = db.prepare('DELETE FROM code_fails WHERE email = ?');

function noteCodeFail(email) {
  const r = stmtGetCodeFail.get(email);
  const count = (r ? r.count : 0) + 1;
  stmtUpsertCodeFail.run({ email, count });
  return count;
}
function clearCodeFail(email) { stmtDeleteCodeFail.run(email); }

const stmtGetDownloadToken    = db.prepare('SELECT 1 FROM used_download_tokens WHERE nonce = ?');
const stmtInsertDownloadToken = db.prepare('INSERT OR IGNORE INTO used_download_tokens (nonce, expires_at) VALUES (?, ?)');
const stmtPruneDownloadTokens = db.prepare('DELETE FROM used_download_tokens WHERE expires_at < ?');

function isDownloadTokenUsed(nonce) { return !!stmtGetDownloadToken.get(nonce); }
function markDownloadTokenUsed(nonce, expiresAt) { stmtInsertDownloadToken.run(nonce, expiresAt); }
function pruneExpiredDownloadTokens() { stmtPruneDownloadTokens.run(Date.now()); }

const stmtGetAllSteamDescs  = db.prepare('SELECT game_id, description FROM steam_desc_cache');
const stmtUpsertSteamDesc   = db.prepare(`
  INSERT INTO steam_desc_cache (game_id, description, updated_at) VALUES (@game_id, @description, @updated_at)
  ON CONFLICT(game_id) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at
`);

const stmtGetRental = db.prepare('SELECT * FROM game_rentals WHERE email = ? AND game_id = ?');
const stmtUpsertRental = db.prepare(`
  INSERT INTO game_rentals (email, game_id, game_name, section, expires_at)
  VALUES (@email, @game_id, @game_name, @section, @expires_at)
  ON CONFLICT(email, game_id) DO UPDATE SET
    game_name = excluded.game_name, section = excluded.section, expires_at = excluded.expires_at
`);
const stmtGetActiveRentals = db.prepare(
  'SELECT game_id, game_name, section, expires_at FROM game_rentals WHERE email = ? AND expires_at > ?'
);

function getRental(email, gameId) { return stmtGetRental.get(email, gameId) ?? null; }
function getActiveRentals(email, now = Date.now()) { return stmtGetActiveRentals.all(email, now); }

// Atomic sapphire-spend + rental upsert — mirrors activateKeyTx so a crash
// mid-write can never charge sapphires without recording the rental (or the
// reverse).
const rentGameTx = db.transaction((userObj, gameId, gameName, section, expiresAt) => {
  const savedUser = saveUser(userObj);
  stmtUpsertRental.run({ email: userObj.email, game_id: gameId, game_name: gameName, section, expires_at: expiresAt });
  return savedUser;
});

const stmtUpsertLinkCode = db.prepare(`
  INSERT INTO discord_link_codes (discord_id, email, code, expires_at) VALUES (@discord_id, @email, @code, @expires_at)
  ON CONFLICT(discord_id) DO UPDATE SET email = excluded.email, code = excluded.code, expires_at = excluded.expires_at
`);
const stmtGetLinkCode = db.prepare('SELECT * FROM discord_link_codes WHERE discord_id = ?');
const stmtDeleteLinkCode = db.prepare('DELETE FROM discord_link_codes WHERE discord_id = ?');
const stmtUpsertDiscordLink = db.prepare(`
  INSERT INTO discord_links (discord_id, email, linked_at) VALUES (@discord_id, @email, @linked_at)
  ON CONFLICT(discord_id) DO UPDATE SET email = excluded.email, linked_at = excluded.linked_at
`);
const stmtGetDiscordLink = db.prepare('SELECT email FROM discord_links WHERE discord_id = ?');
// Reverse of the above: the account asking "is my Discord linked?" knows its
// own email, not the Discord id. `discord_id` is the primary key, so one
// account could in principle be linked from two Discord users — the newest
// link wins, which is the one /link most recently confirmed.
const stmtGetDiscordLinkByEmail = db.prepare(
  'SELECT discord_id, linked_at FROM discord_links WHERE email = ? ORDER BY linked_at DESC LIMIT 1'
);
const stmtDeleteDiscordLink = db.prepare('DELETE FROM discord_links WHERE discord_id = ?');

function upsertLinkCode(discordId, email, code, expiresAt) {
  stmtUpsertLinkCode.run({ discord_id: discordId, email, code, expires_at: expiresAt });
}
function getLinkCode(discordId) { return stmtGetLinkCode.get(discordId) ?? null; }
function deleteLinkCode(discordId) { stmtDeleteLinkCode.run(discordId); }
function upsertDiscordLink(discordId, email) {
  stmtUpsertDiscordLink.run({ discord_id: discordId, email, linked_at: Date.now() });
}
function getEmailByDiscordId(discordId) { return stmtGetDiscordLink.get(discordId)?.email ?? null; }
function getDiscordLinkByEmail(email) { return stmtGetDiscordLinkByEmail.get(email) ?? null; }
function deleteDiscordLink(discordId) { stmtDeleteDiscordLink.run(discordId); }

const stmtGetProfile = db.prepare('SELECT nickname, avatar, banner, accent FROM profiles WHERE email = ?');
const stmtGetProfileByNick = db.prepare('SELECT email FROM profiles WHERE nickname_lc = ?');
const stmtUpsertProfile = db.prepare(`
  INSERT INTO profiles (email, nickname, nickname_lc, avatar, banner, accent, updated_at)
  VALUES (@email, @nickname, @nickname_lc, @avatar, @banner, @accent, @updated_at)
  ON CONFLICT(email) DO UPDATE SET nickname = excluded.nickname, nickname_lc = excluded.nickname_lc,
    avatar = excluded.avatar, banner = excluded.banner, accent = excluded.accent, updated_at = excluded.updated_at
`);

const EMPTY_PROFILE = { nickname: null, avatar: null, banner: null, accent: null };
function getProfile(email) { return stmtGetProfile.get(email) ?? { ...EMPTY_PROFILE }; }
function isNicknameTaken(nickname, exceptEmail) {
  const row = stmtGetProfileByNick.get(nickname.toLowerCase());
  return !!row && row.email !== exceptEmail;
}
function saveProfile(email, p) {
  stmtUpsertProfile.run({
    email,
    nickname: p.nickname,
    nickname_lc: p.nickname ? p.nickname.toLowerCase() : null,
    avatar: p.avatar,
    banner: p.banner,
    accent: p.accent,
    updated_at: Date.now(),
  });
  return getProfile(email);
}

function getAllSteamDescs() {
  const out = {};
  for (const row of stmtGetAllSteamDescs.all()) out[row.game_id] = row.description;
  return out;
}
function saveSteamDesc(gameId, description) {
  stmtUpsertSteamDesc.run({ game_id: String(gameId), description, updated_at: Date.now() });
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
const stmtInsertNotification = db.prepare('INSERT INTO notifications (kind, title, body, created_at) VALUES (?, ?, ?, ?)');
const stmtListNotifications = db.prepare('SELECT id, kind, title, body, created_at FROM notifications ORDER BY id DESC LIMIT ?');
function addNotification(kind, title, body) {
  const created_at = Date.now();
  const { lastInsertRowid } = stmtInsertNotification.run(kind, title, body, created_at);
  return { id: Number(lastInsertRowid), kind, title, body, created_at };
}
function listNotifications(limit = 50) { return stmtListNotifications.all(limit); }

module.exports = {
  init,
  addNotification, listNotifications,
  getUserByEmail, getUserByAnyEmail, getEmailByHwid, rebindHwid, getUserByReferralCode, isReferralCodeTaken,
  saveUser, createUser, deleteUser, countReferralUsers, getReferredUsers, getAllUsers, resetAllActivationCycles, addSapphires, claimDailyLogin,
  getKey, saveKey, getAllKeys, activateKeyTx,
  getReferralPayouts, getReferralEarnings,
  recordGameActivation, recordUserActivation, getUserActivations, syncUserLibrary, getTopGames,
  loginLocked, noteLoginFail, clearLoginFail,
  noteCodeFail, clearCodeFail,
  isDownloadTokenUsed, markDownloadTokenUsed, pruneExpiredDownloadTokens,
  getAllSteamDescs, saveSteamDesc,
  getProfile, saveProfile, isNicknameTaken,
  getRental, getActiveRentals, rentGameTx,
  upsertLinkCode, getLinkCode, deleteLinkCode,
  upsertDiscordLink, getEmailByDiscordId, getDiscordLinkByEmail, deleteDiscordLink,
};
