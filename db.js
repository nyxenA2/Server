'use strict';
const Database = require('better-sqlite3');
const path     = require('path');
const DB_FILE = process.env.GRIM_DB_PATH || path.join(__dirname, 'grim.db');
const db      = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');
// Schema: legacy idempotent statements + numbered migrations (schema.js, migrations.js).
const { applySchema, avatarHash } = require('./schema');
applySchema(db);

const security = require('./store/security')(db);
const discord  = require('./store/discord')(db);
const devices  = require('./store/devices')(db);
const social   = require('./store/social')(db);
const support  = require('./store/support')(db);
const profiles = require('./store/profiles')(db, { avatarHash });
const { deleteFriendDataTx, ...friends } = social;

const userCache = new Map();
const hwidIndex = new Map();
const refIndex = new Map(); // referral_code -> email
const contactIndex = new Map(); // lowercased contact_email -> email

// The users columns and their defaults (undefined = required). Adding a column: here and in schema.js.
const USER_COLS = {
  email: undefined, password: undefined, hwid: undefined, tier: undefined,
  last_cycle_start: undefined, activations_this_cycle: undefined, extra_activations: undefined,
  exp_date: null, referral_code: null, referred_by: null, secret_word_hash: null,
  email_verified: 0, verify_code: null, verify_code_exp: null, reset_code: null, reset_code_exp: null,
  contact_email: null, pending_email: null, token_version: 0, sapphires: 0, login_streak: 0, last_login_ymd: null, is_promoter: 0,
};
const USER_KEYS = Object.keys(USER_COLS);
const withDefaults = (src) => Object.fromEntries(USER_KEYS.map((k) => [k, src[k] ?? USER_COLS[k]]));
const _rowToUser = withDefaults;

// Keep the lookup maps in step with the cache; `old` is the previous copy of the same user.
function _reindex(u, old) {
  if (old?.referral_code && old.referral_code !== u.referral_code) refIndex.delete(old.referral_code);
  if (u.referral_code) refIndex.set(u.referral_code, u.email);
  const oc = old?.contact_email?.toLowerCase();
  const nc = u.contact_email?.toLowerCase();
  if (oc && oc !== nc) contactIndex.delete(oc);
  if (nc) contactIndex.set(nc, u.email);
}

function _loadCache() {
  const rows = db.prepare('SELECT * FROM users').all();
  for (const row of rows) {
    const u = _rowToUser(row);
    userCache.set(u.email, u);
    hwidIndex.set(u.hwid, u.email);
    _reindex(u);
  }
  console.log(`[DB] Загружено ${userCache.size} пользователей в кэш`);
}

const stmtUpsertUser = db.prepare(`
  INSERT INTO users (${USER_KEYS.join(', ')})
  VALUES (${USER_KEYS.map((k) => '@' + k).join(', ')})
  ON CONFLICT(email) DO UPDATE SET ${USER_KEYS.filter((k) => k !== 'email').map((k) => `${k} = excluded.${k}`).join(', ')}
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
function getUserByReferralCode(code) { return getUserByEmail(refIndex.get(code)); }
// Deleted code stays taken while referred_by uses it.
function isReferralCodeTaken(code)   { return getUserByReferralCode(code) !== null || countReferralUsers(code) > 0; }

function getUserByAnyEmail(email) {
  const lower = String(email).trim().toLowerCase();
  return userCache.get(lower) ?? userCache.get(email) ?? getUserByEmail(contactIndex.get(lower));
}

// Account-chip fields; changes push a `status` SSE hint.
const STATUS_FIELDS = ['tier', 'exp_date', 'sapphires', 'activations_this_cycle', 'extra_activations', 'last_cycle_start', 'email_verified', 'is_promoter', 'referral_code'];
let onStatusChange = null;
function setOnStatusChange(fn) { onStatusChange = fn; }

function saveUser(userObj) {
  const existing = userCache.get(userObj.email) ?? {};
  const merged   = { ...existing, ...userObj };
  // Skip the save when nothing changed.
  if (userCache.has(merged.email) && Object.keys(merged).every((k) => merged[k] === existing[k])) return existing;
  // DB first: a failed write leaves the cache untouched.
  stmtUpsertUser.run(withDefaults(merged));
  userCache.set(merged.email, merged);
  hwidIndex.set(merged.hwid, merged.email);
  _reindex(merged, existing);
  if (onStatusChange && STATUS_FIELDS.some((k) => merged[k] !== existing[k])) {
    try { onStatusChange(merged.email); } catch {}
  }
  return merged;
}

// Restore cache from DB after rollback.
function reloadUser(email) {
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (row) {
    const old = userCache.get(email);
    const u = _rowToUser(row);
    userCache.set(email, u);
    _reindex(u, old);
  }
}
// Transaction saving a user; cache rolls back with it.
const userTx = (fn) => {
  const tx = db.transaction(fn);
  return (userObj, ...rest) => {
    try { return tx(userObj, ...rest); } catch (e) { reloadUser(userObj.email); throw e; }
  };
};

// Move account to another hwid, dropping the old index entry.
function rebindHwid(email, hwid) {
  const user = userCache.get(email);
  if (!user) return null;
  const saved = saveUser({ ...user, hwid });
  if (user.hwid !== hwid) hwidIndex.delete(user.hwid);
  return saved;
}

function createUser(data) {
  if (userCache.has(data.email)) throw new Error('EMAIL_EXISTS');
  if (hwidIndex.has(data.hwid))  throw new Error('HWID_EXISTS');
  saveUser({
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
  stampNewUser(data.email);
  return getUserByEmail(data.email);
}

function addSapphires(email, amount) {
  const user = userCache.get(email);
  if (!user) return null;
  return saveUser({ ...user, sapphires: (user.sapphires || 0) + amount });
}

// Daily streak 1..7 sapphires, then resets; once per Moscow day (last_login_ymd), the players' midnight.
const MSK_YMD = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }); // built once: toLocaleDateString makes one per call
const ymd = (ms) => MSK_YMD.format(ms);
function claimDailyLogin(email) {
  const user = userCache.get(email);
  if (!user) return null;

  const today = ymd(Date.now());
  if (user.last_login_ymd === today) {
    return { awarded: 0, streak: user.login_streak || 0, sapphires: user.sapphires || 0, alreadyClaimed: true };
  }

  const yesterday = ymd(Date.now() - 86400000);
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

const stmtCountReferred = /** @type {Stmt<[string], { n: number }>} */ (db.prepare('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?'));
function countReferralUsers(referralCode) {
  return referralCode ? stmtCountReferred.get(referralCode).n : 0;
}

function getAllUsers() { return Array.from(userCache.values()); }

// Hard-delete by email, return rows for backup. referral_payouts stays (payout ledger).
const deleteUserTx = db.transaction((email) => {
  const backup = {
    user:          /** @type {Stmt<[string], UserRow>} */ (db.prepare('SELECT * FROM users WHERE email = ?')).get(email),
    profile:       db.prepare('SELECT * FROM profiles WHERE email = ?').get(email) ?? null,
    rentals:       db.prepare('SELECT * FROM game_rentals WHERE email = ?').all(email),
    discord_links: db.prepare('SELECT * FROM discord_links WHERE email = ?').all(email),
  };
  if (!backup.user) return null;
  for (const table of ['users', 'profiles', 'game_rentals', 'user_activations', 'discord_links', 'discord_link_codes', 'beta_testers', 'hwid_resets', 'reports', 'account_ips', 'devices']) {
    db.prepare(`DELETE FROM ${table} WHERE email = ?`).run(email);
  }
  db.prepare('DELETE FROM login_fails WHERE substr(email, 1, ?) = ?').run(email.length + 1, email + '|');
  db.prepare('DELETE FROM code_fails WHERE email IN (?, ?, ?)').run(email, `reset:${email}`, `verify:${email}`);
  return backup;
});

function deleteUser(email) {
  const backup = deleteUserTx(email);
  if (!backup) return null;
  deleteFriendDataTx(email);
  const gone = userCache.get(email);
  userCache.delete(email);
  hwidIndex.delete(backup.user.hwid);
  if (gone?.referral_code) refIndex.delete(gone.referral_code);
  if (gone?.contact_email) contactIndex.delete(gone.contact_email.toLowerCase());
  return backup;
}

function resetAllActivationCycles() {
  const now = Date.now();
  const users = Array.from(userCache.values());
  // One commit instead of one per user.
  db.transaction(() => { for (const u of users) saveUser({ ...u, activations_this_cycle: 0, last_cycle_start: now }); })();
  return users.length;
}

// Referral history: invited accounts and verified status.
const stmtReferred = /** @type {Stmt<[string], { email: string, email_verified: number }>} */ (db.prepare('SELECT email, email_verified FROM users WHERE referred_by = ?'));
function getReferredUsers(referralCode) {
  return referralCode ? stmtReferred.all(referralCode).map((u) => ({ email: u.email, email_verified: u.email_verified === 1 })) : [];
}

const keyFromRow = (row) => ({
  code:        row.code,
  type:        row.type,
  reward_type: row.reward_type,
  tier:        row.tier,
  cycles:      row.cycles,
  used:        row.used === 1,
  used_by:     JSON.parse(row.used_by || '[]'),
  source:      row.source ?? 'funpay',
});

function getKey(code) {
  if (!code) return null;
  const row = stmtGetKey.get(String(code).trim().toUpperCase());
  return row ? keyFromRow(row) : null;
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
  return stmtGetAllKeys.all().map(keyFromRow);
}

function init() { _loadCache(); }

// Prepared once: better-sqlite3 has no statement cache, a prepare per call re-parses the SQL.
const stmtRecordGameActivation = db.prepare(`
  INSERT INTO game_activations (game_id, game_name, count) VALUES (?, ?, 1)
  ON CONFLICT(game_id) DO UPDATE SET count = count + 1, game_name = excluded.game_name
`);
const stmtRecordUserActivation = db.prepare(`
  INSERT INTO user_activations (email, game_id, game_name, activated_at, is_permanent) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(email, game_id) DO UPDATE SET game_name = excluded.game_name, activated_at = excluded.activated_at, is_permanent = max(user_activations.is_permanent, excluded.is_permanent)
`);
const stmtUserActivationIds = /** @type {Stmt<[string], { game_id: string }>} */ (db.prepare('SELECT game_id FROM user_activations WHERE email = ?'));
const stmtDeleteUserActivation = db.prepare('DELETE FROM user_activations WHERE email = ? AND game_id = ?');
const stmtUserActivations = /** @type {Stmt<[string, number], ActivationRow>} */ (db.prepare('SELECT game_id, game_name, activated_at, is_permanent FROM user_activations WHERE email = ? ORDER BY activated_at DESC LIMIT ?'));
const stmtTopGames = /** @type {Stmt<[number], TopGameRow>} */ (db.prepare('SELECT game_id, game_name, count FROM game_activations ORDER BY count DESC LIMIT ?'));

function recordGameActivation(gameId, gameName) {
  stmtRecordGameActivation.run(String(gameId), String(gameName));
}

function recordUserActivation(email, gameId, gameName, isPermanent = 0) {
  stmtRecordUserActivation.run(email, String(gameId), String(gameName), Date.now(), isPermanent ? 1 : 0);
}

const stmtCountPermanent = db.prepare('SELECT COUNT(*) AS n FROM user_activations WHERE email = ? AND is_permanent = 1 AND activated_at >= ?');
const stmtPruneFree = db.prepare('DELETE FROM user_activations WHERE email = ? AND activated_at < ? AND is_permanent = 0');
function countPermanentActivations(email, since) { return stmtCountPermanent.get(email, since).n; }
function pruneExpiredFreeActivations(email, before) { stmtPruneFree.run(email, before); }

// Sync library to user_activations: drop missing, never add (quota).
const syncUserLibraryTx = db.transaction((email, games) => {
  const keep = new Set(games.map((g) => g.id));
  for (const r of stmtUserActivationIds.all(email)) if (!keep.has(r.game_id)) stmtDeleteUserActivation.run(email, r.game_id);
});
const stmtHasUserActivation = db.prepare('SELECT 1 FROM user_activations WHERE email = ? AND game_id = ?');
function hasUserActivation(email, gameId) { return !!stmtHasUserActivation.get(email, String(gameId)); }
function syncUserLibrary(email, games) { syncUserLibraryTx(email, games); }

function getUserActivations(email, limit = 100) {
  return stmtUserActivations.all(email, limit);
}

function getTopGames(limit = 5) {
  return stmtTopGames.all(limit);
}

const stmtInsertReferralPayout = db.prepare(`
  INSERT INTO referral_payouts (referrer_email, referred_email, sapphires, commission, key_code, item, created_at)
  VALUES (@referrer_email, @referred_email, @sapphires, @commission, @key_code, @item, @created_at)
`);
const stmtGetReferralPayouts = /** @type {Stmt<[string, number], PayoutRow>} */ (db.prepare(`
  SELECT referred_email, sapphires, commission, key_code, item, created_at
  FROM referral_payouts WHERE referrer_email = ? ORDER BY created_at DESC LIMIT ?
`));
const stmtSumReferralCommission = /** @type {Stmt<[string], { total: number }>} */ (db.prepare(`
  SELECT COALESCE(SUM(commission), 0) AS total FROM referral_payouts WHERE referrer_email = ?
`));

function getReferralPayouts(referrerEmail, limit = 200) {
  return stmtGetReferralPayouts.all(referrerEmail, limit);
}
// Referrers with unpaid commission, biggest balance first.
const stmtEarners = /** @type {Stmt<[], EarnerRow>} */ (db.prepare(`
  SELECT u.email, u.referral_code, e.total AS earned, e.total - COALESCE(p.total, 0) AS balance,
         (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.referral_code) AS referred
  FROM users u
  JOIN (SELECT referrer_email, SUM(commission) AS total FROM referral_payouts GROUP BY referrer_email) e ON e.referrer_email = u.email
  LEFT JOIN (SELECT referrer_email, SUM(amount) AS total FROM referral_paid GROUP BY referrer_email) p ON p.referrer_email = u.email
  WHERE u.referral_code IS NOT NULL AND u.referral_code != '' AND balance > 0
  ORDER BY balance DESC
`));
function getEarners() { return stmtEarners.all(); }
function getReferralEarnings(referrerEmail) {
  return stmtSumReferralCommission.get(referrerEmail).total;
}

// `payout` logs the referrer's ruble cut in the same transaction; `payout.bonus` goes to sapphires.
function logPayout(payout) {
  if (payout?.bonus) addSapphires(payout.referrer_email, payout.bonus);
  if (payout) {
    stmtInsertReferralPayout.run({
      referrer_email: payout.referrer_email,
      referred_email: payout.referred_email,
      sapphires: payout.sapphires,
      commission: payout.commission,
      key_code: payout.key_code ?? null,
      item: payout.item ?? null,
      created_at: Date.now(),
    });
  }
}
const activateKeyTxRaw = db.transaction((userObj, keyObj, payout) => {
  const savedUser = saveUser(userObj);
  saveKey(keyObj);
  logPayout(payout);
  return savedUser;
});
function activateKeyTx(userObj, keyObj, payout) {
  try { return activateKeyTxRaw(userObj, keyObj, payout); } catch (e) {
    reloadUser(userObj.email);
    if (payout) reloadUser(payout.referrer_email);
    throw e;
  }
}

// Paid order -> user + referral payout in one transaction. The pending -> paid flip is the idempotency
// guard: returns null when the order was already settled (repeated webhook).
const stmtOrderPaid = db.prepare(
  "UPDATE orders SET status = 'paid', paid_rub = @paid_rub, paid_at = @paid_at WHERE id = @id AND status = 'pending'");
const payOrderTxRaw = db.transaction((orderId, paidRub, userObj, payout) => {
  if (stmtOrderPaid.run({ id: orderId, paid_rub: paidRub, paid_at: Date.now() }).changes !== 1) return null;
  const savedUser = saveUser(userObj);
  logPayout(payout);
  return savedUser;
});
function payOrderTx(orderId, paidRub, userObj, payout) {
  try { return payOrderTxRaw(orderId, paidRub, userObj, payout); } catch (e) {
    reloadUser(userObj.email);
    if (payout) reloadUser(payout.referrer_email);
    throw e;
  }
}

const stmtGetAllSteamDescs = /** @type {Stmt<[], { game_id: string, description: string }>} */ (db.prepare('SELECT game_id, description FROM steam_desc_cache'));
const stmtUpsertSteamDesc   = db.prepare(`
  INSERT INTO steam_desc_cache (game_id, description, updated_at) VALUES (@game_id, @description, @updated_at)
  ON CONFLICT(game_id) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at
`);

const stmtGetAllSteamGenres = /** @type {Stmt<[], { game_id: string, genres: string }>} */ (db.prepare('SELECT game_id, genres FROM steam_genre_cache'));
const stmtUpsertSteamGenres = db.prepare(`
  INSERT INTO steam_genre_cache (game_id, genres, updated_at) VALUES (@game_id, @genres, @updated_at)
  ON CONFLICT(game_id) DO UPDATE SET genres = excluded.genres, updated_at = excluded.updated_at
`);

const stmtGetRental = /** @type {Stmt<[string, string], RentalRow>} */ (db.prepare('SELECT * FROM game_rentals WHERE email = ? AND game_id = ?'));
const stmtUpsertRental = db.prepare(`
  INSERT INTO game_rentals (email, game_id, game_name, section, expires_at)
  VALUES (@email, @game_id, @game_name, @section, @expires_at)
  ON CONFLICT(email, game_id) DO UPDATE SET
    game_name = excluded.game_name, section = excluded.section, expires_at = excluded.expires_at
`);
const stmtGetActiveRentals = /** @type {Stmt<[string, number], ActiveRentalRow>} */ (db.prepare(
  'SELECT game_id, game_name, section, expires_at FROM game_rentals WHERE email = ? AND expires_at > ?'
));

function getRental(email, gameId) { return stmtGetRental.get(email, gameId) ?? null; }
function getActiveRentals(email, now = Date.now()) { return stmtGetActiveRentals.all(email, now); }

// Atomic spend + rental upsert, like activateKeyTx.
const rentGameTx = userTx((userObj, gameId, gameName, section, expiresAt) => {
  const savedUser = saveUser(userObj);
  stmtUpsertRental.run({ email: userObj.email, game_id: gameId, game_name: gameName, section, expires_at: expiresAt });
  return savedUser;
});


// ─── Referral money paid out, self-service hardware resets ──────────────────
const stmtAddReferralPaid = db.prepare(
  'INSERT INTO referral_paid (referrer_email, amount, paid_by, created_at) VALUES (?, ?, ?, ?)'
);
const stmtSumReferralPaid = /** @type {Stmt<[string], { total: number }>} */ (db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM referral_paid WHERE referrer_email = ?'));
const stmtListReferralPaid = /** @type {Stmt<[string, number], PaidRow>} */ (db.prepare(
  'SELECT amount, created_at FROM referral_paid WHERE referrer_email = ? ORDER BY created_at DESC LIMIT ?'
));
function addReferralPaid(email, amount, paidBy) { return stmtAddReferralPaid.run(email, amount, paidBy ?? null, Date.now()).lastInsertRowid; }
function getReferralPaid(email) { return stmtSumReferralPaid.get(email).total; }
function getReferralPaidList(email, limit = 25) { return stmtListReferralPaid.all(email, limit); }


const stmtHasPayoutFor = db.prepare('SELECT 1 FROM referral_payouts WHERE referred_email = ? LIMIT 1');
function hasReferralPayoutFor(email) { return !!stmtHasPayoutFor.get(email); }



function getAllSteamDescs() {
  const out = {};
  for (const row of stmtGetAllSteamDescs.all()) out[row.game_id] = row.description;
  return out;
}
function getAllSteamGenres() {
  const out = {};
  for (const row of stmtGetAllSteamGenres.all()) {
    try { out[row.game_id] = JSON.parse(row.genres); } catch { /* skip corrupt row */ }
  }
  return out;
}
function saveSteamGenres(gameId, genres) {
  stmtUpsertSteamGenres.run({ game_id: String(gameId), genres: JSON.stringify(genres), updated_at: Date.now() });
}
function saveSteamDesc(gameId, description) {
  stmtUpsertSteamDesc.run({ game_id: String(gameId), description, updated_at: Date.now() });
}




const stmtStampNewUser = db.prepare(`
  UPDATE users SET created_at = ?, public_id = (SELECT COALESCE(MAX(public_id), 0) + 1 FROM users)
  WHERE email = ? AND public_id IS NULL
`);
const stmtUserMeta = /** @type {Stmt<[string], { public_id: number | null, created_at: number | null }>} */ (db.prepare('SELECT public_id, created_at FROM users WHERE email = ?'));
const stmtEmailByPublicId = /** @type {Stmt<[number], { email: string }>} */ (db.prepare('SELECT email FROM users WHERE public_id = ?'));
function stampNewUser(email) { stmtStampNewUser.run(Date.now(), email); }
function getUserMeta(email) { return stmtUserMeta.get(email) ?? { public_id: null, created_at: null }; }
function getEmailByPublicId(id) { return stmtEmailByPublicId.get(Number(id))?.email ?? null; }



// Server state that survives restarts (kv table).
const stmtGetState = /** @type {Stmt<[string], { value: string }>} */ (db.prepare('SELECT value FROM kv WHERE key = ?'));
const stmtSetState = db.prepare(`
  INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
function getState(key) { return stmtGetState.get(key)?.value ?? null; }
function setState(key, value) { stmtSetState.run(key, value, Date.now()); }

// Health check: the database file answers a query.
const stmtPing = /** @type {Stmt<[], { n: number }>} */ (db.prepare('SELECT COUNT(*) AS n FROM users'));
function ping() { return stmtPing.get().n; }

// Catalog tables games + game_depots in order.
const getGameCatalog = () => require('./lib/gamesStore').listAll(db);

module.exports = {
  ...security, ...discord, ...devices, ...friends, ...support, ...profiles,
  // Raw handle for routes owning their own tables.
  raw: db,
  init, ping, getGameCatalog, getState, setState,
  getUserByEmail, getUserByAnyEmail, getEmailByHwid, rebindHwid, getUserByReferralCode, isReferralCodeTaken,
  saveUser, setOnStatusChange, createUser, deleteUser, countReferralUsers, getReferredUsers, getAllUsers, resetAllActivationCycles, addSapphires, claimDailyLogin,
  getKey, saveKey, getAllKeys, activateKeyTx, payOrderTx,
  getReferralPayouts, getReferralEarnings, getEarners,
  recordGameActivation, recordUserActivation, countPermanentActivations, pruneExpiredFreeActivations, hasUserActivation, getUserActivations, syncUserLibrary, getTopGames,
  hasReferralPayoutFor,
  getAllSteamDescs, saveSteamDesc, getAllSteamGenres, saveSteamGenres,
  getRental, getActiveRentals, rentGameTx,
  addReferralPaid, getReferralPaid, getReferralPaidList,
  stampNewUser, getUserMeta, getEmailByPublicId,
};
