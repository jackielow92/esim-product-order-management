/**
 * Refunds and profit per order: before activation, after use, partial,
 * on every channel; buyer and provider amounts kept apart; refunded eSIMs never shown again.
 */
import { TestApp, createTestApp, lazadaPushHeaders, stubLazadaOrder, stubShopeeOrder, takeEventsFor, uid, unitsOf, websiteOrder } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

const refundUnitsOf = (refundId: number) => t.prisma.refundUnit.findMany({ where: { refundId }, orderBy: { id: 'asc' } });

describe('1. refund before activation', () => {
  it('website: the buyer gets everything back at once; we claim the full cost from the provider', async () => {
    // TH 5GB / 7 days: cost 3.76 USD, price 22.56 MYR, PSP fee 1.00
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'TH-P-5GB-7D', quantity: 1 }]);
    await t.settle();

    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({ reason: 'Trip cancelled' }).expect(201)).body;
    expect(refund).toMatchObject({ status: 'APPROVED', source: 'WEBSITE_BUYER', buyerRefundMyr: '22.56' });
    const [ru] = await refundUnitsOf(refund.id);
    expect(ru).toMatchObject({ usageStage: 'NOT_ACTIVATED', providerCreditStatus: 'TO_REQUEST' });

    // The eSIM is gone from the buyer's view and from the order.
    const view = (await t.http.get(`/website/orders/${ref}`).expect(200)).body;
    expect(view.status).toBe('REFUNDED');
    expect(view.items[0].esims[0]).toEqual({ unitId: ru.unitId, state: 'REFUNDED', iccid: null, qrCode: null });
    expect(await t.delivery.deliver(ru.unitId)).toBe(false);

    // Admin files the claim, the provider credits the full cost.
    await t.http.post(`/admin/refund-units/${ru.id}/provider-claim`).send({ ticketRef: 'TCK-1' }).expect(201);
    await t.http.post(`/admin/refund-units/${ru.id}/provider-credit`).send({ amountUsd: 3.76 }).expect(201);

    const p = (await t.http.get(`/admin/orders/${orderId}/profit`).expect(200)).body;
    expect(p.revenue).toMatchObject({ basis: 'SETTLED', amountMyr: -1 }); // 22.56 − 1.00 fee − 22.56 refunded
    expect(p).toMatchObject({ buyerRefundedMyr: 22.56, esimCostMyr: 15.04, providerCreditMyr: 15.04, pendingProviderClaims: 0, profitMyr: -1 });
  });

  it('website: refunded before we bought it → never bought, no cost, nothing to claim', async () => {
    const calls = t.provider.createCalls.length;
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'TH-P-3GB-7D', quantity: 2 }]);
    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(201)).body;
    expect((await refundUnitsOf(refund.id)).map((r) => [r.usageStage, r.providerCreditStatus])).toEqual([
      ['NOT_PURCHASED', 'NOT_APPLICABLE'],
      ['NOT_PURCHASED', 'NOT_APPLICABLE'],
    ]);
    await t.settle();
    expect((await unitsOf(t, orderId)).map((u) => u.status)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(t.provider.createCalls.slice(calls).filter((c) => c.channelOrderNo.includes(ref))).toHaveLength(0);
    const p = await t.profit.forOrder(orderId);
    expect(p).toMatchObject({ status: 'CANCELLED', esimCostMyr: 0, profitMyr: -1 });
  });

  it('refunded while the purchase is in flight: the eSIM is recorded (it cost us) but never delivered', async () => {
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'TH-P-1GB-7D', quantity: 1 }]);
    await t.fulfilment.run(); // create sent, eSIM not back yet
    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(201)).body;
    for (const e of await takeEventsFor(t, orderId)) await t.http.post('/webhooks/provider').send(e).expect(200);
    const [unit] = await unitsOf(t, orderId);
    expect(unit).toMatchObject({ status: 'REFUNDED' });
    expect(unit.iccid).toBeTruthy();
    expect(unit.deliveries).toHaveLength(0);
    expect((await refundUnitsOf(refund.id))[0].providerCreditStatus).toBe('TO_REQUEST');
  });

  it('refunded in flight and then the provider fails to issue: nothing to claim', async () => {
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'TH-P-1GB-10D', quantity: 1 }]);
    t.provider.failNextIssue('5044');
    await t.fulfilment.run();
    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(201)).body;
    for (const e of await takeEventsFor(t, orderId)) await t.http.post('/webhooks/provider').send(e).expect(200);
    expect((await unitsOf(t, orderId))[0].attempts).toHaveLength(1); // no new attempt for a refunded unit
    expect((await refundUnitsOf(refund.id))[0].providerCreditStatus).toBe('NOT_APPLICABLE');
  });

  it('Shopee: an order cancelled on Shopee before delivery is cancelled here', async () => {
    const sn = uid('SHPC');
    stubShopeeOrder(t, sn, [{ sku: 'SG-D-1GB-5D', qty: 2, price: 17.64 }]);
    await t.marketplaces.syncOrder('SHOPEE', sn);
    stubShopeeOrder(t, sn, [{ sku: 'SG-D-1GB-5D', qty: 2, price: 17.64 }], 'CANCELLED');
    expect((await t.marketplaces.syncOrder('SHOPEE', sn)).action).toBe('cancelled');
    expect((await t.marketplaces.syncOrder('SHOPEE', sn)).action).toBe('ignored-cancel'); // repeated push
    const order = await t.prisma.order.findFirstOrThrow({ where: { channel: 'SHOPEE', externalOrderId: sn }, include: { refunds: true } });
    expect(order.status).toBe('CANCELLED');
    expect(order.refunds).toHaveLength(1);
    expect(order.refunds[0]).toMatchObject({ source: 'SHOPEE_CANCELLATION', status: 'APPROVED' });
    expect(Number(order.refunds[0].buyerRefundMyr)).toBe(35.28);
  });
});

describe('2. refund after a few days of use', () => {
  it('Shopee: return after use; the provider credits part of the cost; profit uses the escrow amount', async () => {
    // CN 1GB/day × 5 days: cost 3.52 USD (14.08 MYR), price 21.12 MYR.
    const sn = uid('SHPR');
    stubShopeeOrder(t, sn, [{ sku: 'CN-D-1GB-5D', qty: 1, price: 21.12, modelId: 777 }]);
    const { orderId } = (await t.marketplaces.syncOrder('SHOPEE', sn)) as { orderId: number };
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    t.provider.orderStatusChanged(unit.providerOrderNo!, 'INUSE');
    await t.postWebhooks();

    const returnSn = uid('RET');
    const ret = { return_sn: returnSn, order_sn: sn, status: 'REFUND_PAID', refund_amount: 10, reason: 'Slow data', item: [{ item_id: 9000, model_id: 777, variation_sku: 'CN-D-1GB-5D', amount: 1 }] };
    t.transport.on('/api/v2/returns/get_return_list', () => ({ response: { return: [ret], more: false } }));
    expect(await t.marketplaces.pollRefunds('SHOPEE', new Date(0))).toEqual({ checked: 1, applied: 1 });
    expect(await t.marketplaces.pollRefunds('SHOPEE', new Date(0))).toEqual({ checked: 1, applied: 0 }); // idempotent

    const refund = await t.prisma.refund.findFirstOrThrow({ where: { externalRefundId: returnSn }, include: { units: true } });
    expect(refund).toMatchObject({ source: 'SHOPEE_RETURN', status: 'APPROVED' });
    expect(Number(refund.buyerRefundMyr)).toBe(10);
    expect(refund.units[0]).toMatchObject({ usageStage: 'IN_USE', providerCreditStatus: 'TO_REQUEST' });
    expect((await unitsOf(t, orderId))[0].status).toBe('REFUNDED');

    // Before the escrow and the provider's answer, profit is an estimate and provisional.
    let p = await t.profit.forOrder(orderId);
    expect(p.revenue.basis).toBe('ESTIMATED');
    expect(p.pendingProviderClaims).toBe(1);

    await t.refunds.recordProviderCredit(refund.units[0].id, 1.0); // provider gives back 1.00 of 3.52 USD
    t.transport.on('/api/v2/payment/get_escrow_detail', () => ({
      response: { order_sn: sn, order_income: { escrow_amount: 9.62, buyer_total_amount: 21.12, commission_fee: 0.8, service_fee: 0.7 } },
    }));
    await t.http.post(`/admin/orders/${orderId}/import-finance`).expect(201);
    await t.http.post(`/admin/orders/${orderId}/import-finance`).expect(201); // idempotent

    p = await t.profit.forOrder(orderId);
    expect(p.revenue).toMatchObject({ basis: 'SETTLED', amountMyr: 9.62 });
    expect(p).toMatchObject({ buyerRefundedMyr: 10, esimCostMyr: 14.08, providerCreditMyr: 4, pendingProviderClaims: 0, profitMyr: -0.46 });
  });

  it('website: refund after use waits for an admin, who decides the amount', async () => {
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'SG-D-3GB-5D', quantity: 1 }]); // 40.56 MYR, cost 6.76 USD
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    t.provider.orderStatusChanged(unit.providerOrderNo!, 'INUSE');
    await t.postWebhooks();

    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({ reason: 'No signal' }).expect(201)).body;
    expect(refund).toMatchObject({ status: 'PENDING_REVIEW', buyerRefundMyr: '0' });
    expect((await unitsOf(t, orderId))[0].status).toBe('DELIVERED'); // nothing changes until decided

    const approved = (await t.http.post(`/admin/refunds/${refund.id}/approve`).send({ buyerRefundMyr: 15, by: 'ops' }).expect(201)).body;
    expect(approved).toMatchObject({ status: 'APPROVED', buyerRefundMyr: '15', decidedBy: 'ops' });
    expect(approved.units[0]).toMatchObject({ usageStage: 'IN_USE', buyerRefundMyr: '15' });
    await t.http.post(`/admin/refunds/${refund.id}/approve`).send({ buyerRefundMyr: 15 }).expect(409);
    expect((await unitsOf(t, orderId))[0].status).toBe('REFUNDED');

    // The provider refuses to credit a used eSIM: 0 is a valid answer.
    await t.http.post(`/admin/refund-units/${approved.units[0].id}/provider-credit`).send({ amountUsd: 0 }).expect(201);
    const p = await t.profit.forOrder(orderId);
    // 40.56 − 1.00 fee − 15.00 refund − 27.04 cost + 0 credit
    expect(p).toMatchObject({ providerCreditMyr: 0, pendingProviderClaims: 0, profitMyr: -2.48 });
  });

  it('website: a rejected refund releases the eSIM, which can be refunded later', async () => {
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'SG-D-3GB-6D', quantity: 1 }]);
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    t.provider.orderStatusChanged(unit.providerOrderNo!, 'USED');
    await t.postWebhooks();
    const first = (await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(201)).body;
    await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(409); // already in a refund
    await t.http.post(`/admin/refunds/${first.id}/reject`).send({ by: 'ops' }).expect(201);
    expect((await unitsOf(t, orderId))[0].status).toBe('DELIVERED');
    const second = (await t.http.post(`/website/orders/${ref}/refunds`).send({}).expect(201)).body;
    expect(second.status).toBe('PENDING_REVIEW');
    expect((await refundUnitsOf(second.id))[0].usageStage).toBe('ENDED');
  });
});

describe('3. partial refund: 1 of 3 eSIMs', () => {
  it('website: the buyer refunds one eSIM; the other two stay active', async () => {
    // VN 1GB / 7 days: price 9.12 MYR, cost 1.52 USD each
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'VN-P-1GB-7D', quantity: 3 }]);
    await t.settle();
    const units = await unitsOf(t, orderId);
    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({ unitIds: [units[1].id] }).expect(201)).body;
    expect(refund).toMatchObject({ status: 'APPROVED', buyerRefundMyr: '9.12' });

    const after = await unitsOf(t, orderId);
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']);
    const view = (await t.http.get(`/website/orders/${ref}`).expect(200)).body;
    expect(view.status).toBe('PARTIALLY_REFUNDED');
    expect(view.items[0].esims.map((e: any) => [e.state, Boolean(e.qrCode)])).toEqual([
      ['READY', true],
      ['REFUNDED', false],
      ['READY', true],
    ]);

    let p = await t.profit.forOrder(orderId);
    expect(p).toMatchObject({ esimCostMyr: 18.24, pendingProviderClaims: 1, profitMyr: -1 }); // 27.36 − 1 − 9.12 − 18.24
    await t.refunds.recordProviderCredit((await refundUnitsOf(refund.id))[0].id, 1.52);
    p = await t.profit.forOrder(orderId);
    expect(p).toMatchObject({ providerCreditMyr: 6.08, profitMyr: 5.08 });
    expect(p.items[0]).toMatchObject({ quantity: 3, unitsBought: 3, unitsRefunded: 1 });
  });

  it('Shopee: a return of 1 unit on a 3-unit line refunds the least-used eSIM', async () => {
    const sn = uid('SHPP');
    stubShopeeOrder(t, sn, [{ sku: 'HKMO-P-5GB-7D', qty: 3, price: 20.64, modelId: 555 }]);
    const { orderId } = (await t.marketplaces.syncOrder('SHOPEE', sn)) as { orderId: number };
    await t.settle();
    const units = await unitsOf(t, orderId);
    // Units 1 and 3 are in use; unit 2 was never activated.
    t.provider.orderStatusChanged(units[0].providerOrderNo!, 'INUSE');
    t.provider.orderStatusChanged(units[2].providerOrderNo!, 'INUSE');
    await t.postWebhooks();

    await t.refunds.applyMarketplaceRefund({
      channel: 'SHOPEE',
      externalOrderId: sn,
      externalRefundId: uid('RET'),
      kind: 'RETURN',
      isCompleted: true,
      buyerRefundMyr: 20.64,
      lines: [{ sellerSku: 'HKMO-P-5GB-7D', quantity: 1 }],
    });
    expect((await unitsOf(t, orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']);
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PARTIALLY_REFUNDED');
  });

  it('Lazada: a reverse order for one order line refunds exactly that eSIM', async () => {
    const id = String((Date.now() + 7) % 1e9);
    stubLazadaOrder(t, id, [
      { sku: 'TH-D-2GB-3D', price: 18.48 },
      { sku: 'TH-D-2GB-3D', price: 18.48 },
      { sku: 'TH-D-2GB-3D', price: 18.48 },
    ]);
    await t.marketplaces.syncOrder('LAZADA', id);
    const order = await t.prisma.order.findFirstOrThrow({ where: { channel: 'LAZADA', externalOrderId: id }, include: { items: { orderBy: { id: 'asc' } } } });
    await t.settle();

    const reverseId = uid('REV');
    t.transport.on('/reverse/getreverseordersforseller', () => ({
      result: {
        items: [
          {
            reverse_order_id: reverseId,
            trade_order_id: id,
            request_type: 'ONLY_REFUND',
            reverse_order_lines: [{ reverse_order_line_id: 1, trade_order_line_id: order.items[2].lineRef, seller_sku_id: 'TH-D-2GB-3D', refund_amount: 1848, reverse_status: 'REFUND_SUCCESS' }],
          },
        ],
      },
    }));
    const raw = JSON.stringify({ seller_id: 1, message_type: 10, data: { reverse_order_id: reverseId, trade_order_id: id }, timestamp: 1, site: 'lazada_my' });
    await t.http.post('/webhooks/lazada').set(lazadaPushHeaders(raw)).send(raw).expect(200);
    await t.http.post('/webhooks/lazada').set(lazadaPushHeaders(raw)).send(raw).expect(200);

    const units = await unitsOf(t, order.id);
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
    const refunds = await t.prisma.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ source: 'LAZADA_REVERSE' });
    expect(Number(refunds[0].buyerRefundMyr)).toBe(18.48);

    // Lazada's finance lines (item credit, commission, reversal) give the settled revenue.
    t.transport.on('/finance/transaction/details/get', () => ({
      code: '0',
      data: [
        { transaction_number: `${id}-1`, transaction_type: 'Orders-Sales', fee_name: 'Item Price Credit', amount: '55.44', transaction_date: '2026-12-01' },
        { transaction_number: `${id}-2`, transaction_type: 'Orders-Lazada Fees', fee_name: 'Commission', amount: '-4.44', transaction_date: '2026-12-01' },
        { transaction_number: `${id}-3`, transaction_type: 'Refunds-Claims', fee_name: 'Reversal Item Price', amount: '-18.48', transaction_date: '2026-12-02' },
      ],
    }));
    await t.marketplaces.importFinance(order.id);
    const p = await t.profit.forOrder(order.id);
    // 32.52 settled − 3 × 3.08 USD × 4 cost (36.96) + 0 credit recorded yet
    expect(p).toMatchObject({ revenue: { basis: 'SETTLED', amountMyr: 32.52 }, esimCostMyr: 36.96, profitMyr: -4.44, pendingProviderClaims: 1 });
  });
});

describe('guards', () => {
  it('rejects a provider credit above the eSIM cost, and one for an eSIM never bought', async () => {
    const { ref, orderId } = await websiteOrder(t, [{ sku: 'CN-P-3GB-7D', quantity: 2 }]);
    await t.settle();
    const [u1] = await unitsOf(t, orderId);
    const refund = (await t.http.post(`/website/orders/${ref}/refunds`).send({ unitIds: [u1.id] }).expect(201)).body;
    const [ru] = await refundUnitsOf(refund.id);
    await t.http.post(`/admin/refund-units/${ru.id}/provider-credit`).send({ amountUsd: 99 }).expect(400);
    await t.http.post(`/admin/refund-units/${ru.id}/provider-credit`).send({ amountUsd: -1 }).expect(400);

    const { ref: ref2 } = await websiteOrder(t, [{ sku: 'CN-P-3GB-10D', quantity: 1 }]);
    const r2 = (await t.http.post(`/website/orders/${ref2}/refunds`).send({}).expect(201)).body;
    const [ru2] = await refundUnitsOf(r2.id);
    await t.http.post(`/admin/refund-units/${ru2.id}/provider-credit`).send({ amountUsd: 0 }).expect(409);
  });

  it('a unit cannot be in two active refunds, even if two requests race', async () => {
    const { orderId } = await websiteOrder(t, [{ sku: 'CN-P-5GB-7D', quantity: 1 }]);
    await t.settle();
    const [unit] = await unitsOf(t, orderId);
    const results = await Promise.allSettled([1, 2, 3].map(() => t.refunds.request({ orderId, source: 'ADMIN', unitIds: [unit.id], buyerRefundMyr: 5 })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await t.prisma.refundUnit.count({ where: { unitId: unit.id, active: true } })).toBe(1);
  });
});
