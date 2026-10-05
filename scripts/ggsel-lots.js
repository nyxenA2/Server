// Creates/updates the Nova Launcher lots on GGsel and tops their stock back up to
// STOCK. Run on the VPS: cd /root/nova-server && node scripts/ggsel-lots.js
// Covers are read from /root/nova-server/gg-covers/ (local copies: Server/gg-covers/, gitignored). Prints the GGSEL_GOODS mapping.
const fs = require('fs');
const { call } = require('./ggsel-lib');
const KEY = process.env.GGSEL_API_KEY;
const img = (f) => fs.readFileSync(`/root/nova-server/gg-covers/${f}`).toString('base64');
const STOCK = 200; // ponytail: identical instruction texts as stock; refill when it runs low

const INSTR_RU = [
  'Как получить покупку:',
  '1. После оплаты скопируйте УНИКАЛЬНЫЙ КОД заказа — он на странице покупки и в письме от GGsel.',
  '2. Откройте Nova Launcher → Профиль → «Промокод».',
  '3. Вставьте код и нажмите «Применить» — начисление произойдёт сразу.',
  'Код привязывается к одному аккаунту и работает один раз.',
].join('\n');
const INSTR_EN = [
  'How to get your purchase:',
  '1. After paying, copy the order UNIQUE CODE — it is on the purchase page and in the GGsel email.',
  '2. Open Nova Launcher → Profile → "Promo code".',
  '3. Paste the code and press "Apply" — it is credited instantly.',
  'One code works once, for one account.',
].join('\n');
const tierDesc = (ru, en, days) => ({
  description_ru: `${ru}\n\nПодписка на ${days} дней в Nova Launcher. Если тариф уже активен — срок продлевается.`,
  description_en: `${en}\n\n${days}-day subscription in Nova Launcher. If the plan is already active, it is extended.`,
});
const sapDesc = (n) => ({
  description_ru: `${n} Сапфиров на ваш аккаунт Nova Launcher.\n\nСапфиры — валюта лаунчера: на них можно купить игры навсегда или взять их в аренду.`,
  description_en: `${n} Sapphires for your Nova Launcher account.\n\nSapphires are the launcher currency: buy games forever or rent them.`,
});

const TIERS = {
  VIP: { cover: 'VIp.png', ru: 'VIP: раздел 18+, приоритет загрузок, 2 активации за 3 дня.', en: 'VIP: 18+ section, priority downloads, 2 activations per 3 days.' },
  PRO: { cover: 'Pro.png', ru: 'PRO: всё из VIP, раздел «Уникальные», 3 активации за 3 дня.', en: 'PRO: everything in VIP, "Unique" section, 3 activations per 3 days.' },
  MAX: { cover: 'Max.png', ru: 'MAX: всё из PRO, раздел «Эксклюзив», онлайн-дополнения, приоритетная поддержка, 5 активаций за 3 дня.', en: 'MAX: everything in PRO, "Exclusive" section, online add-ons, priority support, 5 activations per 3 days.' },
};
// [tier, days, GGsel offer id (null = create on next run, then paste the
// printed id here or a rerun creates a duplicate), price in rubles].
// 90/180/360-day lots created 2026-10-03.
// Longer plans are discounted vs. 30-day plans bought back to back: 90 d -15%, 180 d -25%, 360 d -35%.
// Mirror the prices in NovaLauncher/src/pages/SubscriptionPage.tsx PLANS.
const TIER_LOTS = [
  ['VIP', 30, 103260519, 159], ['VIP', 90, 103334552, 405], ['VIP', 180, 103334554, 716], ['VIP', 360, 103334556, 1240],
  ['PRO', 30, 103260520, 299], ['PRO', 90, 103334558, 762], ['PRO', 180, 103334559, 1346], ['PRO', 360, 103334561, 2332],
  ['MAX', 30, 103260521, 449], ['MAX', 90, 103334564, 1145], ['MAX', 180, 103334565, 2021], ['MAX', 360, 103334567, 3502],
];

const LOTS = [
  // tier cycles are 3-day CYCLE_TIMEs: 30 days = 10.
  ...TIER_LOTS.map(([tier, days, id, price]) => ({
    id, reward: { type: 'tier_upgrade', tier, cycles: days / 3 }, cover: TIERS[tier].cover, price,
    title_ru: `Nova Launcher ${tier} — ${days} дней`, title_en: `Nova Launcher ${tier} — ${days} days`,
    ...tierDesc(TIERS[tier].ru, TIERS[tier].en, days),
  })),
  { id: 103260470, reward: { type: 'sapphires', cycles: 100 }, cover: 'Sapphire.png', price: 100, title_ru: '100 Сапфиров — Nova Launcher', title_en: '100 Sapphires — Nova Launcher', ...sapDesc(100) },
  { id: 103260522, reward: { type: 'sapphires', cycles: 250 }, cover: 'Sapphire.png', price: 250, title_ru: '250 Сапфиров — Nova Launcher', title_en: '250 Sapphires — Nova Launcher', ...sapDesc(250) },
  { id: 103260523, reward: { type: 'sapphires', cycles: 500 }, cover: 'Sapphire.png', price: 500, title_ru: '500 Сапфиров — Nova Launcher', title_en: '500 Sapphires — Nova Launcher', ...sapDesc(500) },
];

(async () => {
  const goods = {};
  for (const lot of LOTS) {
    const { id, reward, cover, ...fields } = lot;
    const c = 'data:image/png;base64,' + img(cover);
    const body = {
      ...fields, instructions_ru: INSTR_RU, instructions_en: INSTR_EN,
      cover_image_ru: c, cover_image_en: c, currency: 'RUB',
      category_id: 105468, is_autoselling: true, delivery: 'auto',
      min_quantity: 1, max_quantity: 10, is_unlimited_quantity: false,
    };
    let [s, j] = id ? await call('PATCH', `/api_sellers/v2/offers/${id}`, KEY, body)
                    : await call('POST', '/api_sellers/v2/offers', KEY, body);
    const offerId = id || (j && j.data && j.data.id);
    console.log(fields.title_ru, '→', s, offerId, s >= 300 ? JSON.stringify(j).slice(0, 400) : j.data.status);
    if (!offerId || s >= 300) continue;
    goods[offerId] = { ...reward, rub: fields.price }; // rub: base of the 55% referral commission
    // Delivered text for autoselling — not a secret, the unique code is what
    // gets redeemed. GGsel forbids autoselling with unlimited stock, so stock is
    // STOCK numbered copies of the instructions.
    const prodPath = `/api_sellers/v2/offers/${offerId}/products`;
    const [, pj] = await call('GET', `${prodPath}?limit=100`, KEY);
    const stale = (pj.data || []).filter(p => p.status === 'in_stock' && !p.value.startsWith('Как получить')).map(p => p.id);
    if (stale.length) console.log('  archive stale', (await call('DELETE', prodPath, KEY, { product_ids: stale }))[0]);
    // Product list is paginated (100/page), so take the stock count from the offer itself.
    const have = Math.max(0, (j.data.quantity ?? 0) - stale.length);
    for (let n = have; n < STOCK; n += 100) {
      const products = Array.from({ length: Math.min(100, STOCK - n) }, (_, i) => ({ value: `${INSTR_RU}\n\n${INSTR_EN}\n\n#${offerId}-${n + i + 1}` }));
      const [as, aj] = await call('POST', prodPath, KEY, { products });
      console.log('  content +' + products.length, as, as >= 300 ? JSON.stringify(aj).slice(0, 300) : 'ok');
    }
  }
  const ids = Object.keys(goods).map(Number);
  const [bs, bj] = await call('POST', '/api_sellers/v2/offers/batch_activate', KEY, { offer_ids: ids });
  console.log('activate', bs, JSON.stringify(bj).slice(0, 200));
  console.log('GGSEL_GOODS=' + JSON.stringify(goods));
})();
