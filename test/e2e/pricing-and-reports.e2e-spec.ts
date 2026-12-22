/** Listings in the database, pricing and price push, and the profit report. */
import { TestApp, createTestApp, stubShopeeOrder, uid, websiteOrder } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

const variation = (channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA', sellerSku: string) =>
  t.prisma.listingVariation.findUniqueOrThrow({ where: { channel_sellerSku: { channel, sellerSku } }, include: { listing: true } });

describe('listings in the database', () => {
  it('seeded every channel: each product once per channel (enforced by a unique key)', async () => {
    for (const channel of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) {
      expect(await t.prisma.listingVariation.count({ where: { channel, active: true } })).toBe(570);
    }
    expect(await t.prisma.listing.count({ where: { channel: 'SHOPEE', status: 'ACTIVE' } })).toBe(35);
    expect(await t.prisma.listing.count({ where: { channel: 'LAZADA', status: 'ACTIVE' } })).toBe(11);
    const shopee = (await t.http.get('/admin/listings?channel=SHOPEE').expect(200)).body;
    expect(Math.max(...shopee.map((l: any) => l.variations))).toBeLessThanOrEqual(50);
  });

  it('regenerating is idempotent and keeps price overrides and marketplace ids', async () => {
    const v = await variation('LAZADA', 'SG-P-30GB-30D');
    await t.pricing.setOverride(v.id, 120);
    await t.http.post('/admin/listings/regenerate/LAZADA').expect(201);
    const after = await variation('LAZADA', 'SG-P-30GB-30D');
    expect(after.id).toBe(v.id);
    expect(after.externalSkuId).toBe(v.externalSkuId);
    expect(Number(after.priceOverrideMyr)).toBe(120);
    expect(await t.prisma.listing.count({ where: { channel: 'LAZADA', status: 'ACTIVE' } })).toBe(11);
    await t.pricing.setOverride(v.id, null);
  });
});

describe('pricing', () => {
  it('a Shopee override is pushed to Shopee (signed update_price) by the worker', async () => {
    const v = await variation('SHOPEE', 'SG-P-10GB-7D'); // default 35.40 in "Singapore Data Plan 1–10GB" (8.88 – 44.28)
    const res = (await t.http.put(`/admin/variations/${v.id}/price`).send({ priceMyr: 39.9, by: 'ops' }).expect(200)).body;
    expect(res).toMatchObject({ oldPriceMyr: 35.4, newPriceMyr: 39.9, withinLimits: true });

    await t.workers.tick();
    const push = t.transport.requestsTo('/api/v2/product/update_price').at(-1)!;
    expect(push.body).toEqual({ item_id: Number(v.listing.externalItemId), price_list: [{ model_id: Number(v.externalSkuId), original_price: 39.9 }] });
    expect(new URL(push.url).searchParams.get('sign')).toMatch(/^[0-9a-f]{64}$/);
    const after = await variation('SHOPEE', 'SG-P-10GB-7D');
    expect(Number(after.lastPushedPriceMyr)).toBe(39.9);
    expect(await t.prisma.priceChange.count({ where: { variationId: v.id, source: 'ADMIN_OVERRIDE' } })).toBe(1);
  });

  it('refuses a Shopee price that breaks the 7× range of its listing, unless forced', async () => {
    const v = await variation('SHOPEE', 'SG-P-1GB-3D'); // cheapest in its listing (8.88; max 44.28)
    const err = (await t.http.put(`/admin/variations/${v.id}/price`).send({ priceMyr: 5 }).expect(422)).body;
    expect(err.message).toMatch(/7×/);
    const forced = (await t.http.put(`/admin/variations/${v.id}/price`).send({ priceMyr: 5, force: true }).expect(200)).body;
    expect(forced.withinLimits).toBe(false);
    await t.http.put(`/admin/variations/${v.id}/price`).send({ priceMyr: null }).expect(200);
  });

  it('prices differ per channel; a website override is used at checkout and never pushed', async () => {
    const web = await variation('WEBSITE', 'TH-P-20GB-30D');
    const jobs = await t.prisma.pricePushJob.count();
    await t.http.put(`/admin/variations/${web.id}/price`).send({ priceMyr: 69 }).expect(200);
    expect(await t.prisma.pricePushJob.count()).toBe(jobs);
    const quote = (await t.http.post('/website/quote').send({ items: [{ sku: 'TH-P-20GB-30D', quantity: 2 }] }).expect(201)).body;
    expect(quote.totalMyr).toBe(138);
    expect(await t.pricing.variationPrice((await variation('LAZADA', 'TH-P-20GB-30D')).id)).toBe(78.6);
    await t.http.put(`/admin/variations/${web.id}/price`).send({ priceMyr: null }).expect(200);
  });

  it('only the latest price of a variation is pushed', async () => {
    const v = await variation('LAZADA', 'VN-P-5GB-7D');
    await t.pricing.setOverride(v.id, 33);
    await t.pricing.setOverride(v.id, 34);
    const jobs = await t.prisma.pricePushJob.findMany({ where: { variationId: v.id }, orderBy: { id: 'asc' } });
    expect(jobs.map((j) => [Number(j.priceMyr), j.status])).toEqual([
      [33, 'SUPERSEDED'],
      [34, 'PENDING'],
    ]);
    await t.workers.tick();
    const sent = t.transport.requestsTo('/product/price_quantity/update').map((r) => r.form!.payload).filter((p) => p.includes('VN-P-5GB-7D'));
    expect(sent).toEqual([expect.stringContaining('<Price>34.00</Price>')]);
    await t.pricing.setOverride(v.id, null);
  });

  it('a new pricing rule re-prices every variation without override; reverting cancels unsent pushes', async () => {
    const res = (await t.http.put('/admin/pricing-rule').send({ channel: 'LAZADA', fxUsdMyr: 4.0, markup: 1.6 }).expect(200)).body;
    expect(res.pricePushesQueued).toBeGreaterThan(560);
    expect(await t.pricing.variationPrice((await variation('LAZADA', 'CN-P-1GB-3D')).id)).toBe(7.81); // 1.22 × 4 × 1.6
    await t.http.put('/admin/pricing-rule').send({ channel: 'LAZADA', fxUsdMyr: 4.0, markup: 1.5 }).expect(200);
    expect(await t.pricing.variationPrice((await variation('LAZADA', 'CN-P-1GB-3D')).id)).toBe(7.32);
    // Pushes left to send are only the ones that differ from what Lazada already shows.
    const pending = await t.prisma.pricePushJob.findMany({ where: { channel: 'LAZADA', status: 'PENDING' } });
    expect(pending.length).toBeLessThan(5);
  });
});

describe('profit report', () => {
  it('groups profit, margin and refund rate by channel, destination and day, consistent with per-order profit', async () => {
    // Shopee timestamps have second precision: start the window on a whole second, after every
    // order of earlier tests.
    await new Promise((r) => setTimeout(r, 1100));
    const from = new Date(Math.floor(Date.now() / 1000) * 1000);
    const a = await websiteOrder(t, [{ sku: 'CN-P-5GB-7D', quantity: 2 }]);
    const b = await websiteOrder(t, [{ sku: 'TH-D-1GB-3D', quantity: 1 }]);
    const sn = uid('SHPX');
    stubShopeeOrder(t, sn, [{ sku: 'VN-P-10GB-7D', qty: 1, price: 52.32 }]);
    await t.marketplaces.syncOrder('SHOPEE', sn);
    await t.settle();
    await t.http.post(`/website/orders/${b.ref}/refunds`).send({}).expect(201);

    const byChannel = (await t.http.get(`/admin/reports/profit?groupBy=channel&from=${from.toISOString()}`).expect(200)).body;
    expect(byChannel.rows.map((r: any) => r.key).sort()).toEqual(['SHOPEE', 'WEBSITE']);
    const web = byChannel.rows.find((r: any) => r.key === 'WEBSITE');
    expect(web).toMatchObject({ orders: 2, unitsSold: 3, unitsRefunded: 1, refundRatePct: 33.33 });
    const shp = byChannel.rows.find((r: any) => r.key === 'SHOPEE');
    expect(shp.estimatedRevenuePct).toBe(100); // no escrow yet

    const orderProfits = await Promise.all([a.orderId, b.orderId].map((id) => t.profit.forOrder(id)));
    const shopeeOrder = await t.prisma.order.findFirstOrThrow({ where: { externalOrderId: sn } });
    orderProfits.push(await t.profit.forOrder(shopeeOrder.id));
    const sumProfit = Math.round(orderProfits.reduce((s, p) => s + p.profitMyr, 0) * 100) / 100;
    expect(byChannel.total.profitMyr).toBeCloseTo(sumProfit, 2);
    expect(byChannel.total.orders).toBe(3);

    const byDest = (await t.http.get(`/admin/reports/profit?groupBy=destination&from=${from.toISOString()}`).expect(200)).body;
    expect(byDest.rows.map((r: any) => r.key).sort()).toEqual(['CN', 'TH', 'VN']);
    const byDay = (await t.http.get(`/admin/reports/profit?groupBy=day&from=${from.toISOString()}`).expect(200)).body;
    expect(byDay.rows).toHaveLength(1);
    expect(byDay.rows[0].key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
