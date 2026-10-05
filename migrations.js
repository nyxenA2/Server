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
];
