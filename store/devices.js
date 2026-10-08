'use strict';
// Launcher devices, account IPs, self-service hardware resets.
module.exports = (db) => {
  const stmtGetHwidReset = db.prepare('SELECT at FROM hwid_resets WHERE email = ?');
  const stmtSetHwidReset = db.prepare(
    'INSERT INTO hwid_resets (email, at) VALUES (?, ?) ON CONFLICT(email) DO UPDATE SET at = excluded.at'
  );
  // Recent login IPs; bot flags self-referral.
  const stmtNoteIp = db.prepare(`
    INSERT INTO account_ips (email, ip, last_at) VALUES (?, ?, ?)
    ON CONFLICT(email, ip) DO UPDATE SET last_at = excluded.last_at
  `);
  const stmtSharedIps = db.prepare(`
    SELECT DISTINCT a.ip FROM account_ips a JOIN account_ips b ON a.ip = b.ip WHERE a.email = ? AND b.email = ?
  `);
  function noteAccountIp(email, ip) { if (ip) stmtNoteIp.run(email, String(ip), Date.now()); }
  function sharedIps(x, y) { return stmtSharedIps.all(x, y).map((r) => r.ip); }

  // Launcher devices (see migrations.js 'devices').
  const stmtListDevices = db.prepare('SELECT id, name, created_at, last_seen FROM devices WHERE email = ? ORDER BY created_at');
  const stmtGetDevice = db.prepare('SELECT id FROM devices WHERE email = ? AND id = ?');
  const stmtAddDevice = db.prepare('INSERT INTO devices (email, id, name, created_at, last_seen) VALUES (?, ?, ?, ?, ?)');
  const stmtTouchDevice = db.prepare('UPDATE devices SET last_seen = ?, name = COALESCE(?, name) WHERE email = ? AND id = ?');
  const stmtRemoveDevice = db.prepare('DELETE FROM devices WHERE email = ? AND id = ?');
  const stmtClearDevices = db.prepare('DELETE FROM devices WHERE email = ?');
  function listDevices(email) { return stmtListDevices.all(email); }
  function hasDevice(email, id) { return !!stmtGetDevice.get(email, String(id)); }
  function addDevice(email, id, name) { const now = Date.now(); stmtAddDevice.run(email, id, name ?? null, now, now); }
  function touchDevice(email, id, name) { stmtTouchDevice.run(Date.now(), name ?? null, email, id); }
  function removeDevice(email, id) { return stmtRemoveDevice.run(email, String(id)).changes > 0; }
  function clearDevices(email) { stmtClearDevices.run(email); }

  function getHwidResetAt(email) { return stmtGetHwidReset.get(email)?.at ?? null; }
  function setHwidResetAt(email) { stmtSetHwidReset.run(email, Date.now()); }

  return {
    noteAccountIp, sharedIps, listDevices, hasDevice, addDevice, touchDevice, removeDevice, clearDevices, getHwidResetAt, setHwidResetAt,
  };
};
