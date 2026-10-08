'use strict';
// Friendships, blocks, co-op sessions.
module.exports = (db) => {
  const pair = (x, y) => (x < y ? [x, y] : [y, x]);
  const stmtGetFriendship = db.prepare('SELECT * FROM friendships WHERE a = ? AND b = ?');
  const stmtListFriendships = db.prepare('SELECT * FROM friendships WHERE a = ? OR b = ?');
  const stmtInsertFriendship = db.prepare(
    "INSERT INTO friendships (a, b, status, requested_by, created_at) VALUES (?, ?, 'pending', ?, ?)"
  );
  const stmtAcceptFriendship = db.prepare("UPDATE friendships SET status = 'accepted' WHERE a = ? AND b = ?");
  const stmtDeleteFriendship = db.prepare('DELETE FROM friendships WHERE a = ? AND b = ?');
  const stmtIsBlocked = db.prepare('SELECT 1 FROM friend_blocks WHERE blocker = ? AND blocked = ?');
  const stmtInsertBlock = db.prepare('INSERT OR IGNORE INTO friend_blocks (blocker, blocked, created_at) VALUES (?, ?, ?)');
  const stmtDeleteBlock = db.prepare('DELETE FROM friend_blocks WHERE blocker = ? AND blocked = ?');
  const stmtListBlocks = db.prepare('SELECT blocked FROM friend_blocks WHERE blocker = ?');
  const stmtEmailByNick = db.prepare('SELECT email, nickname FROM profiles WHERE nickname_lc = ?');

  function getFriendship(x, y) { return stmtGetFriendship.get(...pair(x, y)) ?? null; }
  function listFriendships(email) { return stmtListFriendships.all(email, email); }
  function addFriendRequest(from, to) { stmtInsertFriendship.run(...pair(from, to), from, Date.now()); }
  function acceptFriendship(x, y) { stmtAcceptFriendship.run(...pair(x, y)); }
  function deleteFriendship(x, y) { stmtDeleteFriendship.run(...pair(x, y)); }
  function isBlocked(blocker, blocked) { return !!stmtIsBlocked.get(blocker, blocked); }
  const blockUserTx = db.transaction((blocker, blocked) => {
    stmtInsertBlock.run(blocker, blocked, Date.now());
    stmtDeleteFriendship.run(...pair(blocker, blocked));
  });
  function blockUser(blocker, blocked) { blockUserTx(blocker, blocked); }
  function unblockUser(blocker, blocked) { stmtDeleteBlock.run(blocker, blocked); }
  function listBlocked(email) { return stmtListBlocks.all(email).map((r) => r.blocked); }
  function getEmailByNickname(nickname) { return stmtEmailByNick.get(String(nickname).trim().toLowerCase()) ?? null; }

  const stmtInsertCoop = db.prepare(`
    INSERT INTO coop_sessions (id, token, game, host, guest, state, video_mode, created_at, expires_at)
    VALUES (@id, @token, @game, @host, @guest, @state, @video_mode, @created_at, @expires_at)
  `);
  const stmtGetCoop = db.prepare('SELECT * FROM coop_sessions WHERE id = ?');
  const stmtSetCoopState = db.prepare('UPDATE coop_sessions SET state = ?, expires_at = ? WHERE id = ?');
  const stmtOpenCoopFor = db.prepare(
    "SELECT * FROM coop_sessions WHERE state != 'closed' AND expires_at > ? AND (host = ? OR guest = ?) ORDER BY created_at DESC"
  );
  const stmtActiveCoops = db.prepare("SELECT * FROM coop_sessions WHERE state = 'active' AND expires_at > ?");
  const stmtExpiredCoops = db.prepare("SELECT * FROM coop_sessions WHERE state != 'closed' AND expires_at <= ?");
  const stmtPruneCoops = db.prepare("DELETE FROM coop_sessions WHERE state = 'closed' OR expires_at < ?");

  function createCoopSession(s) { stmtInsertCoop.run(s); return s; }
  function getCoopSession(id) { return stmtGetCoop.get(String(id)) ?? null; }
  function setCoopState(id, state, expiresAt) { stmtSetCoopState.run(state, expiresAt, id); }
  function openCoopSessionsFor(email) { return stmtOpenCoopFor.all(Date.now(), email, email); }
  function activeCoopSessions() { return stmtActiveCoops.all(Date.now()); }
  function expiredOpenCoopSessions() { return stmtExpiredCoops.all(Date.now()); }
  function pruneCoopSessions() { stmtPruneCoops.run(Date.now()); }

  const deleteFriendDataTx = db.transaction((email) => {
    db.prepare('DELETE FROM friendships WHERE a = ? OR b = ?').run(email, email);
    db.prepare('DELETE FROM friend_blocks WHERE blocker = ? OR blocked = ?').run(email, email);
    db.prepare('DELETE FROM coop_sessions WHERE host = ? OR guest = ?').run(email, email);
    db.prepare('DELETE FROM payout_settings WHERE email = ?').run(email);
  });

  return {
    getFriendship, listFriendships, addFriendRequest, acceptFriendship, deleteFriendship, isBlocked, blockUser, unblockUser, listBlocked, getEmailByNickname,
    createCoopSession, getCoopSession, setCoopState, openCoopSessionsFor, activeCoopSessions, expiredOpenCoopSessions, pruneCoopSessions, deleteFriendDataTx,
  };
};
