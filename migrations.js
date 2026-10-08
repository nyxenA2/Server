'use strict';
// Schema changes made after 2026-10-04, oldest first. Never edit or reorder an
// entry that has shipped: a database remembers how many it has run
// (PRAGMA user_version) and runs only the ones after that.
//
// Add a change by appending:
//   {
//     name: 'users.nickname_color',
//     up: (db) => db.exec('ALTER TABLE users ADD COLUMN nickname_color TEXT'),
//   },
// `up` runs inside a transaction: if it throws, nothing is applied and the
// server refuses to start instead of running on a half-migrated database.
const store = require('./lib/gamesStore');

module.exports = [
  {
    // The catalog moves from games.js into SQLite. An empty database takes its first
    // catalog from games.js (the live file on the VPS), else catalog.snapshot.json.
    // games.js itself is not touched: it stays as an unused fallback for a rollback.
    name: 'games-catalog',
    up: (db) => {
      store.createTables(db);
      const legacy = store.readLegacy(__dirname);
      if (legacy) store.replaceAll(db, legacy);
    },
  },
  {
    // What a referral commission was paid for, now that tiers pay one too.
    name: 'referral_payouts.item',
    up: (db) => db.exec('ALTER TABLE referral_payouts ADD COLUMN item TEXT'),
  },
  {
    // Discord personal cabinets (a private thread per Discord user), the event
    // queue the bot polls to post into them, paid-out referral money, and the
    // last self-service hardware reset.
    name: 'discord-cabinets',
    up: (db) => db.exec(`
      CREATE TABLE discord_cabinets (
        discord_id      TEXT PRIMARY KEY,
        thread_id       TEXT NOT NULL,
        card_message_id TEXT
      );
      CREATE TABLE discord_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        email      TEXT NOT NULL,
        kind       TEXT NOT NULL,
        ref        TEXT NOT NULL,
        payload    TEXT,
        created_at INTEGER NOT NULL,
        delivered  INTEGER NOT NULL DEFAULT 0,
        UNIQUE (email, kind, ref)
      );
      CREATE INDEX idx_discord_events_pending ON discord_events (delivered, created_at);
      CREATE TABLE referral_paid (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        referrer_email TEXT NOT NULL,
        amount         INTEGER NOT NULL,
        paid_by        TEXT,
        created_at     INTEGER NOT NULL
      );
      CREATE INDEX idx_referral_paid_referrer ON referral_paid (referrer_email, created_at DESC);
      CREATE TABLE hwid_resets (
        email TEXT PRIMARY KEY,
        at    INTEGER NOT NULL
      );
    `),
  },
  {
    // The cabinet moved from Discord to the website (same day): its thread
    // registry and event queue go.
    name: 'drop-discord-cabinets',
    up: (db) => db.exec('DROP TABLE discord_cabinets; DROP TABLE discord_events;'),
  },
  {
    // Error reports players send from the launcher profile, and the accounts that
    // get launcher updates before everyone else (the beta channel).
    name: 'reports-and-beta',
    up: (db) => db.exec(`
      CREATE TABLE reports (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        email      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        version    TEXT,
        channel    TEXT NOT NULL DEFAULT 'stable',
        note       TEXT,
        payload    TEXT NOT NULL
      );
      CREATE INDEX idx_reports_created ON reports (created_at DESC);
      CREATE TABLE beta_testers (
        email    TEXT PRIMARY KEY,
        added_at INTEGER NOT NULL
      );
    `),
  },
  {
    // IPs each account registers/logs in from, to flag self-referral cashback
    // (a referrer and its "referred" buyer on one IP) before paying it out.
    name: 'account_ips',
    up: (db) => db.exec(`
      CREATE TABLE account_ips (
        email   TEXT NOT NULL,
        ip      TEXT NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (email, ip)
      );
      CREATE INDEX idx_account_ips_ip ON account_ips (ip);
    `),
  },
  {
    // Launcher devices replace the MachineGuid binding: up to MAX_DEVICES per
    // account, each a random id the launcher keeps DPAPI-sealed. `id` is the
    // sha256 of that secret (it rides in the JWT as `did`).
    name: 'devices',
    up: (db) => db.exec(`
      CREATE TABLE devices (
        email      TEXT NOT NULL,
        id         TEXT NOT NULL,
        name       TEXT,
        created_at INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        PRIMARY KEY (email, id)
      );
    `),
  },
  {
    // games.network / games.join_args: Photon games share a room code through
    // the lobby (see gamesStore.js). createTables adds whatever is missing.
    name: 'games.network',
    up: (db) => store.createTables(db),
  },
  {
    // games.lobby: a lobby can be made for the game (see gamesStore.js).
    name: 'games.lobby',
    up: (db) => store.createTables(db),
  },
  {
    // Direct payments (routes/pay.js): Telegram Stars, Crypto Pay, Skinsback,
    // own wallets (lib/wallet.js). status: pending -> paid | failed. paid_rub
    // is what the provider reported. Wallet orders: network, the address and
    // amount (smallest units) asked for, and the TON subwallet index.
    name: 'orders',
    up: (db) => db.exec(`
      CREATE TABLE orders (
        id           TEXT PRIMARY KEY,
        email        TEXT NOT NULL,
        item         TEXT NOT NULL,
        method       TEXT NOT NULL,
        rub          INTEGER NOT NULL,
        status       TEXT NOT NULL,
        provider_ref TEXT,
        paid_rub     REAL,
        error        TEXT,
        created_at   INTEGER NOT NULL,
        paid_at      INTEGER,
        network      TEXT,
        pay_address  TEXT,
        pay_units    TEXT,
        wallet_index INTEGER UNIQUE
      );
      CREATE INDEX idx_orders_email ON orders (email);
      CREATE UNIQUE INDEX idx_orders_ref ON orders (method, provider_ref);
    `),
  },
];
