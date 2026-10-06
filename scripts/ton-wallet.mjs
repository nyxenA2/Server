// Owner-side tool for the per-order TON addresses (lib/wallet.js). Run it on
// YOUR PC, never on the VPS: it asks for the wallet's 24-word seed, keeps it
// in memory only and talks to toncenter directly.
//
//   node scripts/ton-wallet.mjs pubkey
//       Prints TON_PUBLIC_KEY for the server's .env, and the address of
//       subwallet 0 (the plain v4R2 wallet) — keep ~1 TON there: it pays the
//       gas to move USDT out of the order addresses.
//
//   node scripts/ton-wallet.mjs sweep <storage address> <last index> [--dry]
//       Moves USDT and TON from order addresses 1..<last index> to <storage
//       address>. <last index>: GET /api/admin/wallet-index (x-admin-secret).
//       --dry only lists balances.
//
// Optional env: TONCENTER_API_KEY (else ~1 request/s).
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient, WalletContractV4, JettonMaster, JettonWallet, internal, Address, beginCell, toNano, fromNano, SendMode } from '@ton/ton';

const SUBWALLET_BASE = 698983191; // same as lib/wallet.js
const USDT_TON_MASTER = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GAP = process.env.TONCENTER_API_KEY ? 300 : 1300;

async function askSeed() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const words = (await rl.question('24 seed words (stay on this PC): ')).trim().split(/\s+/);
  rl.close();
  stdout.write('\x1b[1A\x1b[2K'); // wipe the echoed line from the terminal
  if (words.length !== 24) throw new Error('need 24 words');
  return mnemonicToPrivateKey(words);
}

const sub = (publicKey, i) => WalletContractV4.create({ workchain: 0, publicKey, walletId: SUBWALLET_BASE + i });

async function waitSeqno(w, from) {
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    if ((await w.getSeqno()) > from) return;
  }
  throw new Error('transaction did not land in 2 minutes');
}

async function send(w, secretKey, msg, sendMode = SendMode.PAY_GAS_SEPARATELY) {
  const seqno = await w.getSeqno();
  await w.sendTransfer({ seqno, secretKey, sendMode, messages: [msg] });
  await waitSeqno(w, seqno);
}

const [cmd, ...args] = process.argv.slice(2);
const keys = await askSeed();

if (cmd === 'pubkey') {
  console.log(`TON_PUBLIC_KEY=${keys.publicKey.toString('hex')}`);
  console.log(`gas wallet (subwallet 0): ${sub(keys.publicKey, 0).address.toString({ bounceable: false })}`);
  process.exit(0);
}

if (cmd !== 'sweep' || args.length < 2) {
  console.log('usage: pubkey | sweep <storage address> <last index> [--dry]');
  process.exit(1);
}

const storage = Address.parse(args[0]);
const last = Number(args[1]);
const dry = args.includes('--dry');
const client = new TonClient({ endpoint: 'https://toncenter.com/api/v2/jsonRPC', apiKey: process.env.TONCENTER_API_KEY });
const master = client.open(JettonMaster.create(Address.parse(USDT_TON_MASTER)));
const gas = client.open(sub(keys.publicKey, 0));

for (let i = 1; i <= last; i++) {
  const w = client.open(sub(keys.publicKey, i));
  const addr = w.address;
  const ton = await client.getBalance(addr);
  await sleep(GAP);
  const jwAddr = await master.getWalletAddress(addr);
  await sleep(GAP);
  const usdt = await client.open(JettonWallet.create(jwAddr)).getBalance().catch(() => 0n);
  await sleep(GAP);
  if (ton === 0n && usdt === 0n) continue;
  console.log(`#${i} ${addr.toString({ bounceable: false })}  TON ${fromNano(ton)}  USDT ${Number(usdt) / 1e6}`);
  if (dry) continue;

  if (usdt > 0n) {
    // The order address needs TON to pay for the jetton transfer.
    if (ton < toNano('0.1')) {
      await send(gas, keys.secretKey, internal({ to: addr, value: toNano('0.12'), bounce: false }));
      console.log('   gas topped up');
    }
    const body = beginCell()
      .storeUint(0x0f8a7ea5, 32) // jetton transfer
      .storeUint(0, 64)
      .storeCoins(usdt)
      .storeAddress(storage)
      .storeAddress(storage) // excess TON goes to storage too
      .storeBit(0)
      .storeCoins(1n)
      .storeBit(0)
      .endCell();
    await send(w, keys.secretKey, internal({ to: jwAddr, value: toNano('0.08'), bounce: true, body }));
    console.log('   USDT sent');
  }
  // Whatever TON is left goes too.
  if ((await client.getBalance(addr)) > toNano('0.01')) {
    await send(w, keys.secretKey, internal({ to: storage, value: 0n, bounce: false }), SendMode.CARRY_ALL_REMAINING_BALANCE);
    console.log('   TON sent');
  }
}
console.log('done');
