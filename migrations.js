'use strict';
// Changes after 2026-10-04, oldest first. Never edit shipped entries (PRAGMA user_version).
// Append { name, up: (db) => db.exec(...) }; up runs in a transaction, failure aborts start.
const store = require('./lib/gamesStore');

module.exports = [
  {
    // Catalog moves to SQLite: seeded from games.js, else catalog.snapshot.json.
    name: 'games-catalog',
    up: (db) => {
      store.createTables(db);
      const legacy = store.readLegacy(__dirname);
      if (legacy) store.replaceAll(db, legacy);
    },
  },
  {
    // What a referral commission was paid for.
    name: 'referral_payouts.item',
    up: (db) => db.exec('ALTER TABLE referral_payouts ADD COLUMN item TEXT'),
  },
  {
    // Discord cabinets, bot event queue, referral payouts, hardware reset.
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
    // Cabinet moved to the website: drop thread registry and event queue.
    name: 'drop-discord-cabinets',
    up: (db) => db.exec('DROP TABLE discord_cabinets; DROP TABLE discord_events;'),
  },
  {
    // Launcher error reports and beta-channel accounts.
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
    // Login IPs per account, to flag self-referral.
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
    // Launcher devices (MAX_DEVICES per account); `id` = sha256 of the sealed secret (JWT `did`).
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
    // games.network / join_args for Photon room codes.
    name: 'games.network',
    up: (db) => store.createTables(db),
  },
  {
    // Orders of the removed payment system (kept as history); status pending -> paid | failed.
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
  {
    // games.lobby: lobby allowed for the game.
    name: 'games.lobby',
    up: (db) => store.createTables(db),
  },
  {
    // users.referred_by: referral lookups by code.
    name: 'users.referred_by',
    up: (db) => db.exec('CREATE INDEX idx_users_referred_by ON users (referred_by)'),
  },
  {
    // Small server state kept across restarts (rooms.js lobby snapshot).
    name: 'kv',
    up: (db) => db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
  },
  {
    // Ultra permanent slot; the exclusive section is merged into unique.
    name: 'user_activations.permanent_and_exclusive_merge',
    up: (db) => {
      // schema.js addColumn may have added it already on this start
      if (!db.prepare("SELECT 1 FROM pragma_table_info('user_activations') WHERE name = 'is_permanent'").get())
        db.exec('ALTER TABLE user_activations ADD COLUMN is_permanent INTEGER NOT NULL DEFAULT 0');
      db.exec("UPDATE games SET category = 'unique' WHERE category = 'exclusive'");
    },
  },
];
