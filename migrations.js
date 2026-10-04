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
module.exports = [];
