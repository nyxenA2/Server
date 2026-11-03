'use strict';
// Login/code lockouts and one-time download tokens.
module.exports = (db) => {
  const stmtGetLoginFail   = db.prepare('SELECT count, until FROM login_fails WHERE email = ?');
  const stmtUpsertLoginFail = db.prepare(`
    INSERT INTO login_fails (email, count, until) VALUES (@email, @count, @until)
    ON CONFLICT(email) DO UPDATE SET count = excluded.count, until = excluded.until
  `);
  const stmtDeleteLoginFail = db.prepare('DELETE FROM login_fails WHERE email = ?');

  // Key `${email}|${ip}`; `until` = lock end (count 0) or failure window end.
  function loginLocked(key) {
    const r = stmtGetLoginFail.get(key);
    return !!(r && r.count === 0 && r.until > Date.now());
  }
  function noteLoginFail(key, max = 8, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    const r = stmtGetLoginFail.get(key);
    if (r && r.count === 0 && r.until > now) return; // already locked: a failure must not reopen the guesses
    let count = r && r.until > now ? r.count + 1 : 1;
    const until = now + windowMs;
    if (count >= max) count = 0;
    stmtUpsertLoginFail.run({ email: key, count, until });
  }
  function clearLoginFail(key) { stmtDeleteLoginFail.run(key); }
  const stmtPruneLoginFails = db.prepare('DELETE FROM login_fails WHERE until < ?');
  function pruneLoginFails() { stmtPruneLoginFails.run(Date.now()); }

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

  return {
    loginLocked, noteLoginFail, clearLoginFail, pruneLoginFails, noteCodeFail, clearCodeFail, isDownloadTokenUsed, markDownloadTokenUsed, pruneExpiredDownloadTokens,
  };
};
