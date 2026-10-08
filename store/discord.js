'use strict';
// Discord link codes and confirmed links.
module.exports = (db) => {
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
  // Newest link wins (discord_id is the primary key).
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

  return {
    upsertLinkCode, getLinkCode, deleteLinkCode, upsertDiscordLink, getEmailByDiscordId, getDiscordLinkByEmail, deleteDiscordLink,
  };
};
