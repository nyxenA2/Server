'use strict';
// Profiles, avatars, promoter payout details.
module.exports = (db, { avatarHash }) => {
  const stmtAvatarByHash = db.prepare('SELECT avatar FROM profiles WHERE avatar_hash = ? LIMIT 1');
  const stmtAvatarHash = db.prepare('SELECT avatar_hash FROM profiles WHERE email = ?');
  function getAvatarByHash(hash) { return stmtAvatarByHash.get(String(hash))?.avatar ?? null; }
  function getAvatarHash(email) { return stmtAvatarHash.get(email)?.avatar_hash ?? null; }
  const stmtGetProfile = db.prepare('SELECT nickname, avatar, banner, accent FROM profiles WHERE email = ?');
  const stmtGetProfileByNick = db.prepare('SELECT email FROM profiles WHERE nickname_lc = ?');
  const stmtUpsertProfile = db.prepare(`
    INSERT INTO profiles (email, nickname, nickname_lc, avatar, avatar_hash, banner, accent, updated_at)
    VALUES (@email, @nickname, @nickname_lc, @avatar, @avatar_hash, @banner, @accent, @updated_at)
    ON CONFLICT(email) DO UPDATE SET nickname = excluded.nickname, nickname_lc = excluded.nickname_lc,
      avatar = excluded.avatar, avatar_hash = excluded.avatar_hash, banner = excluded.banner, accent = excluded.accent, updated_at = excluded.updated_at
  `);

  // Name-only lookups (friends, rooms): getProfile reads the avatar and banner (up to 200 KB each) too.
  const stmtNickname = db.prepare('SELECT nickname FROM profiles WHERE email = ?');
  const stmtCard = db.prepare(`
    SELECT u.public_id, p.nickname, p.avatar_hash FROM users u LEFT JOIN profiles p ON p.email = u.email WHERE u.email = ?
  `);
  function getNickname(email) { return stmtNickname.get(email)?.nickname ?? null; }
  /** { public_id, nickname, avatar_hash } in one query. */
  function getCard(email) { return stmtCard.get(email) ?? { public_id: null, nickname: null, avatar_hash: null }; }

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
      avatar_hash: avatarHash(p.avatar),
      banner: p.banner,
      accent: p.accent,
      updated_at: Date.now(),
    });
    return getProfile(email);
  }

  const stmtGetPayoutSettings = db.prepare('SELECT bank, account, payout_day, day_changed_at FROM payout_settings WHERE email = ?');
  const stmtUpsertPayoutSettings = db.prepare(`
    INSERT INTO payout_settings (email, bank, account, payout_day, day_changed_at, updated_at)
    VALUES (@email, @bank, @account, @payout_day, @day_changed_at, @updated_at)
    ON CONFLICT(email) DO UPDATE SET bank = excluded.bank, account = excluded.account,
      payout_day = excluded.payout_day, day_changed_at = excluded.day_changed_at, updated_at = excluded.updated_at
  `);
  function getPayoutSettings(email) { return stmtGetPayoutSettings.get(email) ?? null; }
  function savePayoutSettings(email, s) { stmtUpsertPayoutSettings.run({ email, ...s, updated_at: Date.now() }); return getPayoutSettings(email); }

  return {
    getProfile, getNickname, getCard, saveProfile, isNicknameTaken, getAvatarByHash, getAvatarHash, getPayoutSettings, savePayoutSettings,
  };
};
