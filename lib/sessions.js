'use strict';
// One active launcher per account: the last device to open /api/events (friends.js).
// Others get `session_replaced` and no downloads until they take over.
const active = new Map(); // email -> device id (JWT `did`)

// True for a launcher device other than the active one; web tokens and pre-device launchers pass.
function inUseElsewhere(req, email) {
  const did = req._jwt?.did;
  const current = active.get(email);
  return !!(did && current && current !== did);
}

module.exports = { active, inUseElsewhere };
