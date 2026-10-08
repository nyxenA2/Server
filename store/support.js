'use strict';
// Notifications, bug reports, beta testers.
module.exports = (db) => {
  const stmtInsertNotification = db.prepare('INSERT INTO notifications (kind, title, body, created_at) VALUES (?, ?, ?, ?)');
  const stmtListNotifications = db.prepare('SELECT id, kind, title, body, created_at FROM notifications ORDER BY id DESC LIMIT ?');
  let onNotification = null;
  function setOnNotification(fn) { onNotification = fn; }
  function addNotification(kind, title, body) {
    const created_at = Date.now();
    const { lastInsertRowid } = stmtInsertNotification.run(kind, title, body, created_at);
    const n = { id: Number(lastInsertRowid), kind, title, body, created_at };
    if (onNotification) { try { onNotification(n); } catch {} }
    return n;
  }
  function listNotifications(limit = 50) { return stmtListNotifications.all(limit); }

  const stmtAddReport = db.prepare('INSERT INTO reports (email, created_at, version, channel, note, payload) VALUES (?, ?, ?, ?, ?, ?)');
  const stmtListReports = db.prepare('SELECT id, email, created_at, version, channel, note FROM reports ORDER BY id DESC LIMIT ?');
  const stmtGetReport = db.prepare('SELECT * FROM reports WHERE id = ?');
  const stmtDeleteReport = db.prepare('DELETE FROM reports WHERE id = ?');
  const stmtPruneReports = db.prepare('DELETE FROM reports WHERE created_at < ?');
  function addReport(email, { version, channel, note, payload }) {
    return Number(stmtAddReport.run(email, Date.now(), version, channel, note, payload).lastInsertRowid);
  }
  function listReports(limit = 50) { return stmtListReports.all(Math.min(Math.max(Number(limit) || 50, 1), 200)); }
  function getReport(id) { return stmtGetReport.get(Number(id)) ?? null; }
  function deleteReport(id) { return stmtDeleteReport.run(Number(id)).changes > 0; }
  function pruneReports(olderThanMs) { stmtPruneReports.run(Date.now() - olderThanMs); }

  const stmtIsBeta = db.prepare('SELECT 1 FROM beta_testers WHERE email = ?');
  const stmtAddBeta = db.prepare('INSERT OR IGNORE INTO beta_testers (email, added_at) VALUES (?, ?)');
  const stmtDelBeta = db.prepare('DELETE FROM beta_testers WHERE email = ?');
  const stmtListBeta = db.prepare('SELECT email, added_at FROM beta_testers ORDER BY added_at');
  function isBetaTester(email) { return !!stmtIsBeta.get(email); }
  function setBetaTester(email, on) { if (on) stmtAddBeta.run(email, Date.now()); else stmtDelBeta.run(email); }
  function listBetaTesters() { return stmtListBeta.all(); }

  return {
    addNotification, listNotifications, setOnNotification, addReport, listReports, getReport, deleteReport, pruneReports, isBetaTester, setBetaTester, listBetaTesters,
  };
};
