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

- **Review fixes (2026-10-31):** game activations need a verified e-mail; sign-up refuses
  "+tag" aliases and gmail dot tricks of a taken mailbox (`canonEmail`); parallel first launcher
  logins no longer pay the 25-sapphire referral bonus more than once; login lockout also counts
  failures per e-mail across all IPs (40 per 15 min); the WebSocket relay needs a verified e-mail
  and caps 2 MB/s per connection; users columns live in one list (`USER_COLS` in db.js) and
  referral/contact e-mail lookups are map lookups; the daily streak rolls over at Moscow midnight.
- **Security review fixes (2026-11-02):**
  - A WebSocket upgrade with a bad request-target (`GET //`) no longer kills the process (`rooms.js`).
  - Discord launcher login needs a confirm page with the launcher's code (`/api/auth/discord/confirm`). Before, a `/start?l=<attacker's id>` link clicked by a victim gave the attacker the victim's session.
  - One mailbox verifies one account (`mailboxTaken`, canonical, `+tag` aliases included). Before, one inbox minted any number of verified accounts through `new_email`.
  - Code guessing and mail budgets per account across IPs and code kinds (`codeLocked`/`noteCodeGuessFail`/`mailBudget` in `lib/auth.js`): 10 wrong codes an hour, 6 mailed codes an hour. A fresh code no longer refills the guesses (reset, verify, Discord link).
  - Online/exclusive addon files only for a game the account activated or rents (`ownsApp`). Before, they spent no quota and one MAX plan could mirror them all.
  - Gated files from at most 4 networks (/24, /48) per account per day (`tooManyNetworks`, in memory): brakes a shared JWT + device secret.
  - TURN credentials only for a verified account inside a lobby; coturn gets `max-bps`/`bps-capacity` and denies IPv6 peers.
  - Bot archive commit refuses symlinks/hardlinks (listed before unpacking and checked after) and never waits on a password prompt.
  - Lobby names lose markdown/mention characters (they reach the Discord room feed).
  - nginx refuses `/api/bot-admin/games/` uploads without the secret header before reading the body.
- **Audit fixes (2026-11-02, second pass):**
  - Discord sign-in enters an existing account only if its verified mailbox (contact e-mail, else login) is the Discord one. Before, a squatter who verified a different contact e-mail on a login nobody confirmed got the real owner as a guest.
  - Launcher login without `device_secret` is refused once the account has devices (`Device required`): the hwid-only path skipped the device limit and the one-active-PC rule.
  - Unknown e-mail on login still costs one bcrypt compare (timing oracle); sign-up re-checks gmail aliases after the hash `await`; `noteLoginFail` can no longer reopen a lock.
  - `storage/` outside `lua/manifests/online` is an allowlist (`novaemu`, `novaeos`, `Steam.zip`, public `steamtools.zip`); friends cap checked on both sides of an accept; `add-key` tier is VIP/PRO/MAX only.
  - Bot uploads: 4 GB body cap, unique `.part` names, unpacked size and entry count read from `7z l -slt` before extracting (`BOT_MAX_UNPACKED_GB`). `BOT_ADMIN_IPS` pins `/api/bot-admin` to the bot host (set it!).
  - SMTP needs STARTTLS (`SMTP_REQUIRE_TLS=0` to opt out); website nginx block sends X-Frame-Options/nosniff/Referrer-Policy; bootstrap installs fail2ban.
  - Launcher: `guard.beat` and the cloud-save temp file are not written through a reparse point; the co-op client is imported only if it is byte-identical to the bundled one.
- **Payment system removed (2026-10-31)**: `routes/pay.js`, `lib/wallet.js`, `lib/assetpay.js`,
  the GGsel lots and the wallet/GGsel scripts are gone, and so is the site's checkout. Plans are
  bought through a Discord ticket and granted by an admin (`/api/bot-admin/user/tier`). The
  `orders` table stays as history. Plans now also come as 1, 7 and 14 days (`TIER_PRICES`).
  **Payments are back (Enot, 2026-11-03)**: `routes/pay.js`, see docs/flows.md. Tier is granted only by the signed webhook.

## Not yet done

- **Library guard is client-side.** `.lua` files copied away by hand survive it;
  real protection would need the unlock to live server-side.
- **The catalog `.lua` files are public**: `lib/mhImport.js` takes them from the public ManifestHub
  repo, so the paywall guards content anyone can download for free. Only own content (online fixes,
  exclusives) is really protected.
- **Launcher JWT is a 30-day bearer token**: anyone holding it and the device secret (both DPAPI,
  user scope) can use it from any PC; the network cap only slows sharing. Proper fix: short access
  token + refresh with a per-device key.
- **`hwid` at sign-up is a client string**: it's a signal, not a limit.
- **Lobbies, presence and the active-device map live in memory**: a restart
  closes lobbies (deploy.mjs asks first). Persist them if that starts to hurt.
- **Deploy auto-rollback** (`scripts/deploy.mjs`) has not fired for real yet.
- **Web token can still remove devices / unbind hardware** (`/api/devices/remove`, `/api/unbind-hwid`): the website's profile page uses them. Needs a password re-prompt in the site UI first.
- **Server runs as root** from `/root/nova-server` (`chmod o+x /root` for nginx), and 7z unpacks third-party archives there. Move to a `nova` user and `/srv/nova`; set SSH to key-only.
- **Launcher is `requireAdministrator` as a whole**: every elevated write into `%APPDATA%`/Steam folders needs a reparse check (done for guard.beat and cloud saves; `core_install`, `rooms.rs` net.log, `cloud_off` not yet).
- **Defender exclusion path** comes from the user-editable `libraryfolders.vdf`: only profile/TEMP are refused, other folders named `config/lua` pass.
- **UDP co-op relay ignores the session token**; X-Accel gets the raw path (the gate uses the normalized one).
- **Discord-only sign-in, stage 1 (server, 2026-11-03):** accounts are born from a Discord login (key `<id>@discord.nova`) when the Discord account is 30+ days old and in `DISCORD_GUILD_ID`; sign-up by e-mail is closed (410); password login/reset/verify run until `LEGACY_AUTH_UNTIL`; e-mail users link Discord via `POST /api/auth/discord/link-token` plus a confirm page. Still to do: relay redeploy (new scope + `in_guild`), launcher and site UI (login, link button, nickname prompt), bot `link-*` and email-based admin lookups, short access tokens, removal of the legacy routes after the window.
- **Discord-only sign-in, bot (2026-11-03):** bot-admin and `/api/discord/lookup` accept an e-mail, a Discord id or a `<@mention>` (`userByHandle`); `/link` is an info reply, `/verify-link` is gone (run `npm run deploy-commands` in DiscordBot); `link-request`/`link-confirm` answer 410 after `LEGACY_AUTH_UNTIL`; a Discord-born account cannot be unlinked (409). Referral codes still have no entry point for new accounts.
