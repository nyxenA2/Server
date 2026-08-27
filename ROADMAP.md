# Security roadmap

Applied: helmet, CORS allowlist, rate limiting, timingSafeEqual (see commit).

## Fixed

- **`/license/validate` didn't check `token_version`/`hwid`.** `/api/admin/revoke-user`
  bumped `token_version` but the launcher's tier check (`/license/validate`) never
  looked at it, so a revoked token kept granting its tier until it expired (up to
  30 days). Both checks now go through one `tokenStillValid()` used by
  `requireAuth` and `/license/validate` alike, so they can't drift apart again.

## Not yet done

- **Sessions instead of raw license tokens.** Right now every `activate_plugin`-style
  check re-sends the raw license token. Move to short-lived JWTs with a
  `token_version` claim per user, so revoking access is "bump the version",
  not "rotate the token everywhere."
- **HWID/device binding.** Bind a license token to one machine fingerprint at
  first activation; reject if a second device tries the same token unless
  reset by admin.
- **Admin IP allowlist** on top of `x-admin-key`, as a second factor for
  `/plugins/sign`.
- **Short-lived, single-use, HMAC-signed action tokens with nonce** for any
  future file/update delivery (`payload = id:exp:nonce:subject`, verified with
  `timingSafeEqual`, nonce marked used in DB to block replay).
- **Body size limits per-route** if endpoints beyond `/plugins/sign` start
  accepting larger payloads.
