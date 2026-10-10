// Self-check for routes/pay.js: node scripts/test-pay.js (real server.js, temp DB, mocked fetch).
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const dir = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'pay-'));
Object.assign(process.env, {
  GRIM_DB_PATH: path.join(dir, 't.db'), JWT_SECRET: 'x'.repeat(40), PORT: '3998', HOST: '127.0.0.1', RELAY_PORT: '0',
  TELEGRAM_BOT_TOKEN: '123:abc', RUB_PER_STAR: '1.66', STARS_MARKUP: '1.2', CRYPTO_PAY_TOKEN: 'cp-token',
  ASSETPAY_API_KEY: 'ap_key', ASSETPAY_API_SECRET: 'ap-secret', PUBLIC_API_URL: 'https://api.example',
  TON_PUBLIC_KEY: '38c401219eefe36e0573d583b9833ba1e9a0d858594610aad89ebbb01522830a',
  TRON_ADDRESSES: 'TNXoiAJ3dct8Fjg4M9fkLFh9S2v9TXc32G', WALLET_POLL_GAP_MS: '1',
});
const calls = [];
// Mocks: TON balances, TRC20 transfers.
const tonBalance = {}, usdtTonBalance = {};
let tronTxs = [];
let invoiceId = 75; // the second crypto order gets 77, the one its webhook below pays
const realFetch = fetch;
global.fetch = async (url, init) => {
  const u = String(url);
  const j = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (u.startsWith('https://api.telegram.org/')) {
    const method = u.split('/').pop();
    calls.push({ method, body: JSON.parse(init.body) });
    return j({ ok: true, result: method === 'createInvoiceLink' ? 'https://t.me/$invoice' : true });
  }
  if (u.startsWith('https://pay.crypt.bot/')) {
    assert.equal(init.headers['Crypto-Pay-API-Token'], 'cp-token');
    calls.push({ method: 'createInvoice', body: JSON.parse(init.body) });
    return j({ ok: true, result: { invoice_id: ++invoiceId, bot_invoice_url: 'https://t.me/CryptoBot?start=IV77' } });
  }
  if (u.startsWith('https://api.assetpay.gg/')) {
    const ok = (data) => j({ requestId: 'r', success: true, data });
    if (u.endsWith('/auth/authenticate-client')) { assert.equal(init.headers['api-key'], 'ap_key'); calls.push({ method: 'ap-auth', body: JSON.parse(init.body) }); return ok({ token: 'client-jwt' }); }
    assert.equal(init.headers.Authorization, 'client-jwt');
    if (u.includes('/client/inventory')) return ok({ inventory: [
      { id: 'a1', name: 'AK', tradable: true, offer: { price: 1.4, accepted: true } },
      { id: 'a2', name: 'AWP', tradable: true, offer: { price: 1.4, accepted: true } },
      { id: 'a3', name: 'Locked', tradable: false, offer: { price: 9, accepted: true } }], collateral: 0 });
    if (u.endsWith('/client/trading/deposit')) { const body = JSON.parse(init.body); calls.push({ method: 'ap-deposit', body }); return ok({ id: 'T1', status: 'initiated', totalPrice: 2.8, isInstant: false }); }
  }
  if (u.startsWith('https://api.coingecko.com/')) return j({ 'the-open-network': { rub: 125 }, tether: { rub: 85 } });
  if (u.includes('/getAddressBalance')) return j({ ok: true, result: String(tonBalance[new URL(u).searchParams.get('address')] ?? 0) });
  if (u.includes('/api/v3/jetton/wallets')) {
    const b = usdtTonBalance[new URL(u).searchParams.get('owner_address')];
    return j({ jetton_wallets: b ? [{ balance: String(b) }] : [] });
  }
  if (u.startsWith('https://api.trongrid.io/')) return j({ data: tronTxs, success: true });
  return realFetch(url, init);
};
require(path.resolve('server.js'));
const db = require(path.resolve('db.js'));
const jwt = require(path.resolve('node_modules/jsonwebtoken'));
const { _test } = require(path.resolve('routes/pay.js'));
const B = 'http://127.0.0.1:3998';

setTimeout(async () => {
  try {
    const email = 'p@b.c';
    db.saveUser({ email, password: 'x', hwid: 'h1', tier: 'FREE', last_cycle_start: 0, activations_this_cycle: 0, extra_activations: 0, exp_date: null, referral_code: null, referred_by: null, email_verified: 1, sapphires: 0, token_version: 0 });
    const token = jwt.sign({ email, tv: 0 }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    const post = (p, body, headers = {}) =>
      realFetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) })
        .then(async (r) => [r.status, await r.json().catch(() => null)]);
    const user = () => db.getUserByEmail(email);

    let r = await realFetch(B + '/api/pay/methods').then((x) => x.json());
    assert.deepEqual({ ...r.methods, wallet: undefined }, { stars: true, crypto: true, skins: true, wallet: undefined });
    assert.equal(_test.starsFor(159), 115); // 159 ₽ × 1.2 / 1.66
    assert.equal(_test.starsFor(250), 181);
    assert.equal(_test.itemOf('tier:VIP:31'), null);
    assert.equal(_test.itemOf('sapphires:7'), null);

    r = await post('/api/pay/create', { item: 'tier:VIP:999', method: 'stars' }); assert.equal(r[0], 400);
    r = await post('/api/pay/create', { item: 'tier:VIP:30', method: 'paypal' }); assert.equal(r[0], 400);

    // Stars: invoice -> pre-checkout -> successful_payment, replay ignored.
    r = await post('/api/pay/create', { item: 'tier:VIP:30', method: 'stars' });
    assert.equal(r[0], 200); assert.equal(r[1].url, 'https://t.me/$invoice');
    const starsOrder = r[1].order_id;
    const inv = calls.find((c) => c.method === 'createInvoiceLink').body;
    assert.equal(inv.currency, 'XTR'); assert.equal(inv.prices[0].amount, 115); assert.equal(inv.payload, starsOrder);
    const secret = crypto.createHash('sha256').update('tg-webhook:123:abc').digest('hex');
    r = await post('/api/pay/telegram/webhook', { update_id: 1 }, { 'x-telegram-bot-api-secret-token': 'nope' }); assert.equal(r[0], 403);
    await post('/api/pay/telegram/webhook', { pre_checkout_query: { id: 'q1', currency: 'XTR', total_amount: 115, invoice_payload: starsOrder } }, { 'x-telegram-bot-api-secret-token': secret });
    await post('/api/pay/telegram/webhook', { pre_checkout_query: { id: 'q2', currency: 'XTR', total_amount: 5, invoice_payload: starsOrder } }, { 'x-telegram-bot-api-secret-token': secret });
    await new Promise((res) => setTimeout(res, 100));
    const answers = calls.filter((c) => c.method === 'answerPreCheckoutQuery').map((c) => c.body);
    assert.equal(answers.find((a) => a.pre_checkout_query_id === 'q1').ok, true);
    assert.equal(answers.find((a) => a.pre_checkout_query_id === 'q2').ok, false);
    const paid = { message: { successful_payment: { currency: 'XTR', total_amount: 115, invoice_payload: starsOrder, telegram_payment_charge_id: 'ch1' } } };
    await post('/api/pay/telegram/webhook', paid, { 'x-telegram-bot-api-secret-token': secret });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(user().tier, 'VIP');
    const exp = user().exp_date;
    assert.ok(exp > Date.now() + 29 * 864e5);
    await post('/api/pay/telegram/webhook', paid, { 'x-telegram-bot-api-secret-token': secret });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(user().exp_date, exp, 'replayed payment must not extend twice');
    r = await post('/api/pay/order', { id: starsOrder }); assert.equal(r[1].status, 'paid');

    // Same tier again extends: allowed.
    r = await post('/api/pay/create', { item: 'tier:VIP:30', method: 'crypto' }); assert.equal(r[0], 200);

    // Crypto Pay: signed webhook only.
    r = await post('/api/pay/create', { item: 'sapphires:250', method: 'crypto' });
    const cryptoOrder = r[1].order_id;
    const ci = calls.filter((c) => c.method === 'createInvoice').pop().body;
    assert.equal(ci.currency_type, 'fiat'); assert.equal(ci.fiat, 'RUB'); assert.equal(ci.amount, '250');
    const hook = JSON.stringify({ update_id: 5, update_type: 'invoice_paid', payload: { invoice_id: 77, status: 'paid', payload: cryptoOrder } });
    const sig = crypto.createHmac('sha256', crypto.createHash('sha256').update('cp-token').digest()).update(hook).digest('hex');
    const sendHook = (s) => realFetch(B + '/api/pay/crypto/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'crypto-pay-api-signature': s }, body: hook }).then((x) => x.status);
    assert.equal(await sendHook('00'.repeat(32)), 403);
    assert.equal(user().sapphires, 0);
    assert.equal(await sendHook(sig), 200);
    assert.equal(user().sapphires, 250);
    await sendHook(sig);
    assert.equal(user().sapphires, 250, 'replayed crypto webhook must not pay twice');

    // AssetPay: server-side prices, signed callback; underpay becomes sapphires.
    const tu = 'https://steamcommunity.com/tradeoffer/new/?partner=123456&token=AbCd1234';
    r = await post('/api/pay/create', { item: 'tier:PRO:30', method: 'skins', trade_url: 'nope', item_ids: ['a1'] }); assert.equal(r[0], 400);
    r = await post('/api/pay/create', { item: 'tier:PRO:30', method: 'skins', trade_url: tu, item_ids: ['a3'] }); assert.equal(r[0], 400, 'non-tradable item');
    r = await post('/api/pay/skins/inventory', { trade_url: tu });
    assert.equal(r[0], 200); assert.equal(r[1].items.length, 2); assert.equal(r[1].items[0].rub, 118);
    assert.equal(calls.filter((c) => c.method === 'ap-auth').pop().body.clientSteamId, '76561197960389184');
    r = await post('/api/pay/create', { item: 'tier:PRO:30', method: 'skins', trade_url: tu, item_ids: ['a1', 'a2'] });
    assert.equal(r[0], 200); assert.equal(r[1].skins.total_rub, 237);
    const skinsOrder = r[1].order_id;
    const dep = calls.filter((c) => c.method === 'ap-deposit').pop().body;
    assert.deepEqual(dep.items, [{ itemId: 'a1', price: 1.4 }, { itemId: 'a2', price: 1.4 }]); assert.equal(dep.externalId, skinsOrder);
    const sendAp = (trade, sigOverride) => {
      const raw = JSON.stringify({ trade }); const t = Math.floor(Date.now() / 1000);
      const s = crypto.createHmac('sha256', 'ap-secret').update(`d1.${t}.${raw}`).digest('hex');
      return realFetch(B + '/api/pay/skins/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AssetPay-Signature': sigOverride || `t=${t},id=d1,s=${s}` }, body: raw }).then((x) => x.status);
    };
    const trade = { id: 'T1', type: 'deposit', externalId: skinsOrder, totalPrice: 2.8 };
    assert.equal(await sendAp({ ...trade, status: 'completed' }, 't=1,id=d1,s=00'), 401);
    assert.equal(await sendAp({ ...trade, status: 'hold' }), 200);
    assert.equal(user().sapphires, 250, 'hold without instant credit pays nothing');
    assert.equal(await sendAp({ ...trade, status: 'completed' }), 200);
    assert.equal(user().sapphires, 487);
    assert.equal(await sendAp({ ...trade, status: 'completed' }), 200);
    assert.equal(user().sapphires, 487, 'replayed callback must not pay twice');
    assert.equal(user().tier, 'VIP');

    // Wallet: fresh TON address per order.
    r = await realFetch(B + '/api/pay/methods').then((x) => x.json());
    assert.deepEqual(r.methods.wallet, { ton: true, usdt_ton: true, usdt_trc20: true });
    const W = require(path.resolve('lib/wallet.js'));
    r = await post('/api/pay/create', { item: 'sapphires:100', method: 'wallet', network: 'ton' });
    assert.equal(r[0], 200);
    const tonOrder = r[1];
    assert.equal(tonOrder.wallet.address, W.tonAddress(1));
    assert.equal(tonOrder.wallet.amount, '0.8'); // 100 ₽ / 125
    assert.ok(tonOrder.wallet.link.startsWith(`ton://transfer/${W.tonAddress(1)}?amount=800000000`));
    r = await post('/api/pay/create', { item: 'sapphires:100', method: 'wallet', network: 'usdt_ton' });
    const usdtTonOrder = r[1];
    assert.equal(usdtTonOrder.wallet.address, W.tonAddress(2));
    assert.equal(usdtTonOrder.wallet.amount, '1.18'); // 100 ₽ / 85, rounded up to a cent
    r = await post('/api/pay/create', { item: 'sapphires:100', method: 'wallet', network: 'bitcoin' }); assert.equal(r[0], 400);

    const before = user().sapphires;
    tonBalance[W.tonAddress(1)] = 400000000; // half: not yet
    await _test.watchWallets();
    assert.equal(user().sapphires, before);
    tonBalance[W.tonAddress(1)] = 800000000;
    usdtTonBalance[W.tonAddress(2)] = 1180000;
    await _test.watchWallets();
    assert.equal(user().sapphires, before + 200);
    await _test.watchWallets();
    assert.equal(user().sapphires, before + 200, 'a paid wallet order must not pay twice');
    r = await post('/api/pay/order', { id: tonOrder.order_id }); assert.equal(r[1].status, 'paid');

    // TRC20: shared address, unique amount, txid pays once.
    r = await post('/api/pay/create', { item: 'sapphires:250', method: 'wallet', network: 'usdt_trc20' });
    const t1 = r[1];
    r = await post('/api/pay/create', { item: 'sapphires:250', method: 'wallet', network: 'usdt_trc20' });
    const t2 = r[1];
    assert.equal(t1.wallet.address, 'TNXoiAJ3dct8Fjg4M9fkLFh9S2v9TXc32G');
    assert.notEqual(t1.wallet.amount, t2.wallet.amount);
    assert.ok(t2.wallet.amount.startsWith('2.95'));
    const units = (a) => String(Math.round(Number(a) * 1e6));
    tronTxs = [{ transaction_id: 'tx1', to: 'TNXoiAJ3dct8Fjg4M9fkLFh9S2v9TXc32G', value: units(t2.wallet.amount), block_timestamp: Date.now(), token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } }];
    const s0 = user().sapphires;
    await _test.watchWallets();
    assert.equal(user().sapphires, s0 + 250);
    assert.equal((await post('/api/pay/order', { id: t1.order_id }))[1].status, 'pending');
    assert.equal((await post('/api/pay/order', { id: t2.order_id }))[1].status, 'paid');
    await _test.watchWallets();
    assert.equal(user().sapphires, s0 + 250);

    console.log('ALL OK');
    process.exit(0);
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
}, 1500);
