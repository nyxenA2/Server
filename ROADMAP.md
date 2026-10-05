# Security roadmap

Applied: helmet, CORS allowlist, rate limiting, timingSafeEqual (see commit).

## Fixed

- **`/license/validate` didn't check `token_version`/`hwid`.** `/api/admin/revoke-user`
  bumped `token_version` but the launcher's tier check (`/license/validate`) never
  looked at it, so a revoked token kept granting its tier until it expired (up to
  30 days). Both checks now go through one `tokenStillValid()` used by
  `requireAuth` and `/license/validate` alike, so they can't drift apart again.

- **Revocable sessions.** JWTs carry `tv` (token_version): a password reset or
  an admin revoke bumps it and kills every older token.
- **Single-use download tokens** (`appId:exp:nonce:email`, HMAC, nonce burned in
  `used_download_tokens`) — `routes/files.js`.
- **Admin IP allowlist** (`ADMIN_IPS`) on top of `ADMIN_SECRET`.
- **Devices instead of MachineGuid (2026-10-05).** Up to 2 launcher devices per
  account (DPAPI-sealed random secret, sha256 in `devices`, `did` in the JWT),
  one swap a week; one active PC at a time (`lib/sessions.js`); MachineGuid is
  only a sign-up signal now.
- **Activation quota on the server (2026-10-05).** Spent on the first `.lua`
  download (`chargeActivation`), not by the client's own confirm call.
- **Review fixes (2026-10-05):** rentals open files, tier upgrades convert the
  remaining days by price, cache written after the database, Discord link-code
  and reset/verify code try caps, comp keys pay no commission by default,
  disposable e-mails refused, referrer bonus on the friend's first purchase.

## Not yet done

- **Library guard is client-side.** `.lua` files copied away by hand survive it;
  real protection would need the unlock to live server-side.
- **Lobbies, presence and the active-device map live in memory**: a restart
  closes lobbies (deploy.mjs asks first). Persist them if that starts to hurt.
- **Deploy auto-rollback** (`scripts/deploy.mjs`) has not fired for real yet.
