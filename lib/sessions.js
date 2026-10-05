'use strict';
// One active launcher per account: the device whose /api/events stream opened
// last (friends.js writes this). Another device of the same account gets a
// `session_replaced` event and is refused downloads until it takes over again,
// so one account can't be played on two PCs at the same time.
const active = new Map(); // email -> device id (JWT `did`)

// True when the request comes from a launcher device other than the active one.
// Website tokens and pre-device launchers (no `did`) are never blocked here.
function inUseElsewhere(req, email) {
  const did = req._jwt?.did;
  const current = active.get(email);
  return !!(did && current && current !== did);
}

module.exports = { active, inUseElsewhere };
