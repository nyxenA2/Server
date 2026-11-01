// isSafeLua (lib/mhImport.js): SteamTools declarations pass, anything executable is refused. Run: node scripts/lua-selftest.mjs
import assert from 'node:assert';
import { createRequire } from 'node:module';

process.env.JWT_SECRET ||= 'selftest';
const { isSafeLua } = createRequire(import.meta.url)('../lib/mhImport.js');

assert(isSafeLua('-- c\r\naddappid(10)\r\naddappid(null)\r\naddappid(11,0,"ab12")\r\nsetManifestid(11,"123",0)\r\naddtoken(10,"99")\r\n', '10'));
for (const bad of [
  'addappid(10)\nos.execute("calc")',
  'addappid(10) os.execute("x")',
  'addappid(10)\naddappid(io.popen("x"))',
  'addappid(10)\naddappid("a".."b")',
  'addappid(10)\n[[x]]',
  'addappid(10)\naddappid(1);os.exit()',
]) assert(!isSafeLua(bad, '10'), bad);
assert(!isSafeLua('addappid(11)', '10'));
assert(!isSafeLua(undefined, '10'));
console.log('lua-selftest ok');
process.exit(0);
