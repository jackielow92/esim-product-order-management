/**
 * Walks through the main business scenarios against the real HTTP API, in-process, with the mock
 * provider and stub marketplaces:   npm run demo   (needs a seeded DATABASE_URL; adds orders to it)
 *
 *   1. website order, 2 lines, quantity 3 + 1 → 4 eSIMs bought and delivered
 *   2. the same provider webhook three times → still 4 deliveries
 *   3. partial refund: 1 of 3 eSIMs, before activation; provider credits it in full
 *   4. Shopee order, used for a few days, returned; provider credits part; escrow settles
 *   5. profit per order and the profit report
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { MARKETPLACE_ADAPTERS, AdapterMap } from '../src/channels/channel.types';
import { StubTransport } from '../src/channels/transport';
import { PrismaService } from '../src/common/prisma.service';
import { MarketplaceSyncService } from '../src/orders/marketplace-sync.service';
import { MockProvider } from '../src/provider/mock-provider';
import { PROVIDER_API } from '../src/provider/provider.types';
import { WorkerService } from '../src/workers/worker.service';

process.env.WORKERS_ENABLED = 'false';
process.env.PROVIDER_MODE = 'mock';
process.env.CHANNEL_MODE = 'stub';

const step = (s: string) => console.log(`\n\x1b[1m▶ ${s}\x1b[0m`);
const show = (label: string, v: unknown) => console.log(`  ${label}:`, typeof v === 'string' ? v : JSON.stringify(v));

async function main() {
  const app = await NestFactory.create(AppModule, { rawBody: true, logger: ['error', 'warn'] });
  await app.listen(0);
  const base = await app.getUrl();
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base.replace('[::1]', 'localhost') + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`);
    return json as any;
  };
  const provider = app.get<MockProvider>(PROVIDER_API);
  const workers = app.get(WorkerService);
  const transport = (app.get<AdapterMap>(MARKETPLACE_ADAPTERS).SHOPEE as any).transport as StubTransport;
  const run = Date.now().toString(36).toUpperCase();

  step('1. Website order: 3 × Thailand 1GB/day 5 days + 1 × China 10GB 7 days');
  const items = [
    { sku: 'TH-D-1GB-5D', quantity: 3 },
    { sku: 'CN-P-10GB-7D', quantity: 1 },
  ];
  const quote = await api('POST', '/website/quote', { items });
  show('quote (MYR)', quote.totalMyr);
  const ref = `DEMO-${run}`;
  const placed = await api('POST', '/website/orders', { orderRef: ref, buyer: { name: 'Aisyah', email: 'aisyah@example.com' }, items, payment: { pspRef: `pi_${run}`, amountMyr: quote.totalMyr, feeMyr: 2.1 } });
  const again = await api('POST', '/website/orders', { orderRef: ref, buyer: { name: 'Aisyah', email: 'aisyah@example.com' }, items, payment: { pspRef: `pi_${run}`, amountMyr: quote.totalMyr, feeMyr: 2.1 } });
  show('placed', placed);
  show('posted again (idempotent)', again);
  await workers.tick();
  show('provider create calls', provider.createCalls.length);
  let view = await api('GET', `/website/orders/${ref}`);
  show('status', view.status);
  show('eSIMs', view.items.flatMap((i: any) => i.esims.map((e: any) => `${e.state} ${e.iccid}`)));

  step('2. The provider re-sends the "eSIM issued" webhook (eventType 1) three more times');
  const order = await api('GET', `/admin/orders/${placed.orderId}`);
  const unit = order.items[0].units[0];
  const stored = await app.get(PrismaService).providerWebhookEvent.findFirstOrThrow({
    where: { eventType: 1, payload: { path: ['data', 'idempotencyKey'], equals: unit.attempts[0].idempotencyKey } },
  });
  for (let i = 0; i < 3; i++) show(`reply ${i + 1}`, await api('POST', '/webhooks/provider', stored.payload));
  const after = await api('GET', `/admin/orders/${placed.orderId}`);
  show('eSIMs bought', provider.createCalls.filter((c) => c.channelOrderNo.includes(ref)).length);
  show('delivery messages', after.items.flatMap((i: any) => i.units.flatMap((u: any) => u.deliveries)).length);

  step('3. Partial refund: the buyer returns 1 of the 3 Thailand eSIMs before installing it');
  const refund = await api('POST', `/website/orders/${ref}/refunds`, { unitIds: [order.items[0].units[2].id], reason: 'One traveller cancelled' });
  show('refund', { id: refund.id, status: refund.status, buyerRefundMyr: refund.buyerRefundMyr, stage: refund.units[0].usageStage });
  view = await api('GET', `/website/orders/${ref}`);
  show('status', view.status);
  show('Thailand eSIMs', view.items[0].esims.map((e: any) => `${e.state}${e.qrCode ? ' (QR shown)' : ''}`));
  show('provider claims to file', (await api('GET', '/admin/refund-units/pending-provider')).length);
  await api('POST', `/admin/refund-units/${refund.units[0].id}/provider-claim`, { ticketRef: `TCK-${run}` });
  await api('POST', `/admin/refund-units/${refund.units[0].id}/provider-credit`, { amountUsd: 2.94, by: 'ops' });
  const p1 = await api('GET', `/admin/orders/${placed.orderId}/profit`);
  show('profit', { revenue: p1.revenue.amountMyr, basis: p1.revenue.basis, cost: p1.esimCostMyr, credit: p1.providerCreditMyr, profit: p1.profitMyr, margin: p1.marginPct });

  step('4. Shopee order, used for a few days, then returned with a partial refund');
  const sn = `DEMO${run}`;
  transport.on('/api/v2/order/get_order_detail', () => ({
    response: { order_list: [{ order_sn: sn, order_status: 'READY_TO_SHIP', create_time: Math.floor(Date.now() / 1000), pay_time: Math.floor(Date.now() / 1000), buyer_user_id: 99, buyer_username: 'traveller99', item_list: [{ item_id: 1, model_id: 2, model_sku: 'CN-D-1GB-5D', model_quantity_purchased: 1, model_discounted_price: 21.12 }] }] },
  }));
  const sync = app.get(MarketplaceSyncService);
  show('push → ingest', await sync.handleShopeePush({ code: 3, shop_id: 1, data: { ordersn: sn, status: 'READY_TO_SHIP' } }));
  await workers.tick();
  const shopeeOrder = (await api('GET', `/admin/orders/${(await sync.syncOrder('SHOPEE', sn)).orderId}`));
  show('Shopee chat messages sent', transport.requestsTo('/api/v2/sellerchat/send_message').length);
  provider.orderStatusChanged(shopeeOrder.items[0].units[0].providerOrderNo, 'INUSE');
  await workers.tick();
  transport.on('/api/v2/returns/get_return_list', () => ({ response: { return: [{ return_sn: `R${sn}`, order_sn: sn, status: 'REFUND_PAID', refund_amount: 10, item: [{ item_id: 1, model_id: 2, variation_sku: 'CN-D-1GB-5D', amount: 1 }] }], more: false } }));
  show('return poll', await sync.pollRefunds('SHOPEE', new Date(Date.now() - 3600_000)));
  const shopeeRefund = (await api('GET', `/admin/orders/${shopeeOrder.id}`)).refunds[0];
  show('refund', { status: shopeeRefund.status, buyerRefundMyr: shopeeRefund.buyerRefundMyr, stage: shopeeRefund.units[0].usageStage });
  await api('POST', `/admin/refund-units/${shopeeRefund.units[0].id}/provider-credit`, { amountUsd: 1 });
  transport.on('/api/v2/payment/get_escrow_detail', () => ({ response: { order_income: { escrow_amount: 9.62, commission_fee: 0.8, service_fee: 0.7 } } }));
  await api('POST', `/admin/orders/${shopeeOrder.id}/import-finance`);
  const p2 = await api('GET', `/admin/orders/${shopeeOrder.id}/profit`);
  show('profit', { revenue: p2.revenue.amountMyr, source: p2.revenue.source, cost: p2.esimCostMyr, credit: p2.providerCreditMyr, profit: p2.profitMyr });

  step('5. Profit report by channel (all orders in this database)');
  const report = await api('GET', '/admin/reports/profit?groupBy=channel');
  console.table(report.rows.map((r: any) => ({ channel: r.key, orders: r.orders, units: r.unitsSold, refundRate: `${r.refundRatePct}%`, revenue: r.revenueMyr, cost: r.esimCostMyr, credit: r.providerCreditMyr, profit: r.profitMyr, margin: `${r.marginPct}%` })));

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
