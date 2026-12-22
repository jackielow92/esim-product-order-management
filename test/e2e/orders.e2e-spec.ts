/**
 * Orders from all channels, one eSIM per unit, async provider results,
 * duplicate and retry safety, delivery.
 */
import { signProviderPayload } from '../../src/provider/signature';
import { TestApp, createTestApp, lazadaPushHeaders, shopeePush, stubLazadaOrder, stubShopeeOrder, takeEventsFor, uid, unitsOf, websiteOrder } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

describe('website order → provider → delivery', () => {
  it('buys one eSIM per unit (2 lines, quantities 3 and 1 → 4 purchases) and delivers each once', async () => {
    const calls = t.provider.createCalls.length;
    const { orderId, ref } = await websiteOrder(t, [
      { sku: 'TH-D-1GB-5D', quantity: 3 },
      { sku: 'CN-P-10GB-7D', quantity: 1 },
    ]);
    const before = await unitsOf(t, orderId);
    expect(before.map((u) => u.status)).toEqual(['PENDING', 'PENDING', 'PENDING', 'PENDING']);

    await t.settle();

    const newCalls = t.provider.createCalls.slice(calls);
    expect(newCalls).toHaveLength(4);
    expect(new Set(newCalls.map((c) => c.idempotencyKey)).size).toBe(4);
    expect(newCalls.map((c) => c.productCode)).toEqual([
      'A-0021-ES-AU-ab2-D-5D/60D-1GB',
      'A-0021-ES-AU-ab2-D-5D/60D-1GB',
      'A-0021-ES-AU-ab2-D-5D/60D-1GB',
      'A-0047-ES-AU-MQ-T-K7-7D/60D-10GB',
    ]);

    const units = await unitsOf(t, orderId);
    expect(units.every((u) => u.status === 'DELIVERED')).toBe(true);
    expect(units.every((u) => u.qrCode?.startsWith('LPA:1$') && u.iccid)).toBe(true);
    expect(units.every((u) => u.deliveries.length === 1 && u.deliveries[0].status === 'SENT')).toBe(true);
    expect(Number(units[0].costUsd)).toBe(2.94);

    const view = (await t.http.get(`/website/orders/${ref}`).expect(200)).body;
    expect(view.status).toBe('FULFILLED');
    expect(view.items[0].esims.map((e: any) => e.state)).toEqual(['READY', 'READY', 'READY']);
  });

  it('takes the price from our listing, not from the client', async () => {
    await t.http
      .post('/website/orders')
      .send({ orderRef: uid('WEB'), buyer: { email: 'x@example.com' }, items: [{ sku: 'SG-P-1GB-3D', quantity: 1 }], payment: { pspRef: 'p', amountMyr: 0.01 } })
      .expect(400);
  });

  it('rejects unknown SKUs', async () => {
    await t.http.post('/website/quote').send({ items: [{ sku: 'NOPE', quantity: 1 }] }).expect(400);
  });
});

describe('duplicate and retry safety', () => {
  it('the same website order posted twice (even concurrently) is one order with one set of units', async () => {
    const ref = uid('DUP');
    const body = { orderRef: ref, buyer: { email: 'b@example.com' }, items: [{ sku: 'VN-P-3GB-5D', quantity: 2 }], payment: { pspRef: `psp_${ref}`, amountMyr: 39.36 } };
    const results = await Promise.all([1, 2, 3, 4].map(() => t.http.post('/website/orders').send(body)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(results.filter((r) => r.body.created)).toHaveLength(1);
    const orders = await t.prisma.order.findMany({ where: { externalOrderId: ref } });
    expect(orders).toHaveLength(1);
    expect(await unitsOf(t, orders[0].id)).toHaveLength(2);
  });

  it('a webhook delivered three times buys and delivers one eSIM', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'SG-D-2GB-3D', quantity: 1 }]);
    await t.fulfilment.run();
    const [event] = await takeEventsFor(t, orderId);
    for (let i = 0; i < 3; i++) {
      const res = await t.http.post('/webhooks/provider').send(event).expect(200);
      expect(res.body).toEqual({ code: '0000', msg: 'success' });
    }
    const [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');
    expect(unit.deliveries).toHaveLength(1);
    const stored = await t.prisma.providerWebhookEvent.findMany({ where: { payload: { path: ['data', 'idempotencyKey'], equals: unit.attempts[0].idempotencyKey } } });
    expect(stored).toHaveLength(1);
    expect(stored[0].receiveCount).toBe(3);
  });

  it('two different copies of the same result (re-signed) still deliver once', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'SG-D-2GB-4D', quantity: 1 }]);
    await t.fulfilment.run();
    const [event] = await takeEventsFor(t, orderId);
    const copy = { ...event, timestamp: '2030-01-01T00:00:00Z' }; // a retry with a new timestamp
    delete copy.sign;
    copy.sign = signProviderPayload(copy, process.env.PROVIDER_WEBHOOK_SECRET!);
    await Promise.all([t.http.post('/webhooks/provider').send(event), t.http.post('/webhooks/provider').send(copy)]);
    const [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');
    expect(unit.deliveries).toHaveLength(1);
  });

  it('a timeout after the provider did the work: re-sent with the same key, one eSIM bought', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'TH-P-5GB-7D', quantity: 1 }]);
    t.provider.inject({ type: 'lostResponse' });
    await t.fulfilment.run();
    let [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('PURCHASING');
    expect(unit.attempts[0].status).toBe('PENDING');
    const key = unit.attempts[0].idempotencyKey;

    // The webhook arrives before our retry (create response lost, eSIM issued anyway).
    await t.postWebhooks();
    [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');

    // Even if we re-sent, it would be with the same key → the provider replays, no new eSIM.
    const before = t.provider.orders.size;
    await t.provider.createOrder({ productCode: 'A-0021-ES-AU-T-7D/60D-5GB', channelOrderNo: unit.attempts[0].channelOrderNo, idempotencyKey: key });
    expect(t.provider.orders.size).toBe(before);
  });

  it('network errors and rate limits are retried with the same key', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'HKMO-P-3GB-5D', quantity: 1 }]);
    t.provider.inject({ type: 'networkError' }, { type: 'error', code: '0429' });
    await t.fulfilment.run(); // network error
    await t.prisma.purchaseAttempt.updateMany({ where: { unit: { orderItem: { orderId } } }, data: { nextSendAt: new Date() } });
    await t.fulfilment.sendDue(); // 0429
    await t.prisma.purchaseAttempt.updateMany({ where: { unit: { orderItem: { orderId } } }, data: { nextSendAt: new Date() } });
    await t.fulfilment.sendDue(); // success
    await t.postWebhooks();
    const [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');
    expect(unit.attempts).toHaveLength(1);
    expect(unit.attempts[0].sendCount).toBe(3);
    const keys = t.provider.createCalls.filter((c) => c.channelOrderNo === unit.attempts[0].channelOrderNo).map((c) => c.idempotencyKey);
    expect(new Set(keys)).toEqual(new Set([unit.attempts[0].idempotencyKey]));
  });
});

describe('provider failures', () => {
  it('a failed issue (5044 no card) is retried with a new key and then delivered', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'VN-D-1GB-3D', quantity: 1 }]);
    t.provider.failNextIssue('5044');
    await t.settle();
    let [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('PURCHASING');
    expect(unit.attempts.map((a) => a.status)).toEqual(['FAILED', 'PENDING']);
    expect(unit.attempts[0].idempotencyKey).not.toBe(unit.attempts[1].idempotencyKey);
    expect(unit.attempts[1].channelOrderNo).toMatch(/-R2$/);

    await t.prisma.purchaseAttempt.update({ where: { id: unit.attempts[1].id }, data: { nextSendAt: new Date() } });
    await t.settle();
    [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');
    expect(unit.attempts.map((a) => a.status)).toEqual(['FAILED', 'SUCCEEDED']);
  });

  it('after the last attempt fails the unit is FAILED and the order needs attention; admin can retry', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'VN-D-2GB-3D', quantity: 1 }]);
    for (let i = 0; i < 3; i++) {
      t.provider.failNextIssue('5044');
      await t.prisma.purchaseAttempt.updateMany({ where: { unit: { orderItem: { orderId } } }, data: { nextSendAt: new Date() } });
      await t.settle();
    }
    let [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('FAILED');
    expect(unit.attempts).toHaveLength(3);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('ATTENTION');

    await t.http.post(`/admin/units/${unit.id}/retry`).expect(201);
    await t.settle();
    [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('DELIVERED');
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('FULFILLED');
  });

  it('a create the provider rejects (product not on sale) fails at once without retrying', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'VN-D-3GB-3D', quantity: 1 }]);
    t.provider.inject({ type: 'error', code: '5000', subCode: '4013' });
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('FAILED');
    expect(unit.attempts.map((a) => a.errorCode)).toEqual(['5000/4013']);
  });

  it('balance too low holds the purchase (same key) instead of failing it', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'VN-D-3GB-4D', quantity: 1 }]);
    t.provider.inject({ type: 'error', code: '5000', subCode: '4010' });
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    expect(unit.status).toBe('PURCHASING');
    expect(unit.attempts[0]).toMatchObject({ status: 'PENDING', errorCode: '5000/4010' });
    expect(unit.attempts[0].nextSendAt.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
  });
});

describe('provider webhook endpoint', () => {
  it('rejects a bad signature and applies nothing', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'CN-D-1GB-3D', quantity: 1 }]);
    await t.fulfilment.run();
    const [event] = await takeEventsFor(t, orderId);
    await t.http.post('/webhooks/provider').send({ ...event, sign: 'f'.repeat(32) }).expect(401);
    const forged = { ...event, data: { ...event.data, orderInfo: { ...event.data.orderInfo, qrCode: 'LPA:1$evil$X' } } };
    await t.http.post('/webhooks/provider').send(forged).expect(401);
    expect((await unitsOf(t, orderId))[0].status).toBe('PURCHASING');
    await t.http.post('/webhooks/provider').send(event).expect(200);
    expect((await unitsOf(t, orderId))[0].qrCode).toBe(event.data.orderInfo.qrCode);
  });

  it('acknowledges events for orders we do not know', async () => {
    const body: Record<string, unknown> = {
      code: '0000',
      msg: 'success',
      timestamp: '2025-11-10T14:26:05Z',
      data: { eventType: 1, idempotencyKey: '00000000-0000-4000-8000-000000000000', orderInfo: { orderNo: 'PVX', channelOrderNo: 'NOPE', iccid: '1', qrCode: 'LPA:1$x$y' } },
    };
    body.sign = signProviderPayload(body, process.env.PROVIDER_WEBHOOK_SECRET!);
    expect((await t.http.post('/webhooks/provider').send(body).expect(200)).body).toEqual({ code: '0000', msg: 'success' });
  });

  it('records order and profile status changes (eventType 5 and 4)', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'CN-D-2GB-3D', quantity: 1 }]);
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    t.provider.profileChanged(unit.providerOrderNo!, 'Installed');
    t.provider.orderStatusChanged(unit.providerOrderNo!, 'INUSE');
    await t.postWebhooks();
    const after = await t.prisma.esimUnit.findUniqueOrThrow({ where: { id: unit.id } });
    expect(after).toMatchObject({ profileState: 'Installed', providerOrderStatus: 'INUSE' });
    expect(after.activatedAt).not.toBeNull();
  });
});

describe('marketplace orders', () => {
  it('Shopee: a signed push fetches the order, a repeated push and a poll do not duplicate it', async () => {
    const sn = uid('SHP');
    stubShopeeOrder(t, sn, [{ sku: 'TH-P-10GB-7D', qty: 2, price: 35.4 }]);
    const body = { shop_id: 1, code: 3, timestamp: 1, data: { ordersn: sn, status: 'READY_TO_SHIP', update_time: 1 } };
    const push = shopeePush(t, body);
    const server = t.app.getHttpServer();
    const address = server.address() ?? (await new Promise<any>((r) => server.listen(0, () => r(server.address()))));
    const url = `http://127.0.0.1:${address.port}/webhooks/shopee`;

    for (let i = 0; i < 2; i++)
      await t.http.post('/webhooks/shopee').set('host', `127.0.0.1:${address.port}`).set('authorization', push.sign(url)).set('content-type', 'application/json').send(push.raw).expect(200);
    t.transport.on('/api/v2/order/get_order_list', () => ({ response: { order_list: [{ order_sn: sn }], more: false } }));
    await t.marketplaces.pollOrders('SHOPEE', new Date(Date.now() - 3600_000));

    const orders = await t.prisma.order.findMany({ where: { channel: 'SHOPEE', externalOrderId: sn } });
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ buyerRef: '4242', channelStatus: 'READY_TO_SHIP' });
    await t.settle();
    const units = await unitsOf(t, orders[0].id);
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED']);
    expect(t.transport.requestsTo('/api/v2/sellerchat/send_message').length).toBeGreaterThanOrEqual(2);

    await t.http.post('/webhooks/shopee').set('authorization', 'bad').set('content-type', 'application/json').send(push.raw).expect(403);
  });

  it('Shopee: an unpaid order is not fulfilled until it is paid', async () => {
    const sn = uid('SHP');
    stubShopeeOrder(t, sn, [{ sku: 'TH-P-1GB-3D', qty: 1, price: 8.88 }], 'UNPAID');
    expect((await t.marketplaces.syncOrder('SHOPEE', sn)).action).toMatch(/skipped/);
    stubShopeeOrder(t, sn, [{ sku: 'TH-P-1GB-3D', qty: 1, price: 8.88 }], 'READY_TO_SHIP');
    expect((await t.marketplaces.syncOrder('SHOPEE', sn)).action).toBe('created');
  });

  it('Lazada: one order item per unit; the same SKU three times buys three eSIMs', async () => {
    const id = String(Date.now() % 1e9);
    stubLazadaOrder(t, id, [
      { sku: 'HKMO-D-UNL-7D', price: 89.76 },
      { sku: 'HKMO-D-UNL-7D', price: 89.76 },
      { sku: 'HKMO-D-UNL-7D', price: 89.76 },
    ]);
    const raw = JSON.stringify({ seller_id: 1, message_type: 0, data: { trade_order_id: id, order_status: 'pending' }, timestamp: 1, site: 'lazada_my' });
    await t.http.post('/webhooks/lazada').set(lazadaPushHeaders(raw)).send(raw).expect(200);
    await t.http.post('/webhooks/lazada').set(lazadaPushHeaders(raw)).send(raw).expect(200);
    const order = await t.prisma.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: 'LAZADA', externalOrderId: id } }, include: { items: true } });
    expect(order.items).toHaveLength(3);
    expect(Number(order.buyerPaidMyr)).toBeCloseTo(269.28);
    await t.settle();
    expect((await unitsOf(t, order.id)).every((u) => u.status === 'DELIVERED')).toBe(true);
  });
});
