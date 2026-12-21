import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppModule } from '../../src/app.module';
import { MARKETPLACE_ADAPTERS } from '../../src/channels/channel.types';
import { LazadaAdapter, lazadaPushSignature } from '../../src/channels/lazada.adapter';
import { ShopeeAdapter, shopeePushSignature } from '../../src/channels/shopee.adapter';
import { StubTransport } from '../../src/channels/transport';
import { PrismaService } from '../../src/common/prisma.service';
import { loadConfig } from '../../src/config';
import { DeliveryService } from '../../src/delivery/delivery.service';
import { ProfitService } from '../../src/finance/profit.service';
import { ReportService } from '../../src/finance/report.service';
import { FulfilmentService } from '../../src/fulfilment/fulfilment.service';
import { ProviderWebhookService } from '../../src/fulfilment/provider-webhook.service';
import { MarketplaceSyncService } from '../../src/orders/marketplace-sync.service';
import { PricingService } from '../../src/pricing/pricing.service';
import { MockProvider } from '../../src/provider/mock-provider';
import { PROVIDER_API } from '../../src/provider/provider.types';
import { RefundService } from '../../src/refunds/refund.service';
import { WorkerService } from '../../src/workers/worker.service';

const catalogue = JSON.parse(readFileSync(join(__dirname, '../../data/provider-products.json'), 'utf8')).data.list;

export interface TestApp {
  app: INestApplication;
  http: ReturnType<typeof request>;
  prisma: PrismaService;
  provider: MockProvider;
  transport: StubTransport;
  fulfilment: FulfilmentService;
  webhooks: ProviderWebhookService;
  delivery: DeliveryService;
  refunds: RefundService;
  pricing: PricingService;
  profit: ProfitService;
  reports: ReportService;
  marketplaces: MarketplaceSyncService;
  workers: WorkerService;
  /** Buy what is pending and deliver the provider's webhooks through the HTTP endpoint. */
  settle(): Promise<void>;
  /** POST queued provider webhooks to /webhooks/provider; returns the response bodies. */
  postWebhooks(): Promise<unknown[]>;
  close(): Promise<void>;
}

export async function createTestApp(): Promise<TestApp> {
  const config = loadConfig();
  const provider = new MockProvider(config.providerWebhookSecret, catalogue);
  const transport = new StubTransport();
  const adapters = {
    SHOPEE: new ShopeeAdapter(config.shopee, transport),
    LAZADA: new LazadaAdapter(config.lazada, transport),
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PROVIDER_API)
    .useValue(provider)
    .overrideProvider(MARKETPLACE_ADAPTERS)
    .useValue(adapters)
    .compile();
  const app = moduleRef.createNestApplication({ rawBody: true, logger: false });
  await app.init();
  const http = request(app.getHttpServer());
  const t: TestApp = {
    app,
    http,
    prisma: app.get(PrismaService),
    provider,
    transport,
    fulfilment: app.get(FulfilmentService),
    webhooks: app.get(ProviderWebhookService),
    delivery: app.get(DeliveryService),
    refunds: app.get(RefundService),
    pricing: app.get(PricingService),
    profit: app.get(ProfitService),
    reports: app.get(ReportService),
    marketplaces: app.get(MarketplaceSyncService),
    workers: app.get(WorkerService),
    async postWebhooks() {
      const out = [];
      for (const body of provider.takeWebhooks()) out.push((await http.post('/webhooks/provider').send(body).expect(200)).body);
      return out;
    },
    async settle() {
      await t.fulfilment.run();
      await t.postWebhooks();
    },
    async close() {
      await app.close();
    },
  };
  return t;
}

let seq = 0;
/** Unique external order ids across test files sharing one database. */
export const uid = (prefix: string) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`.toUpperCase();

export function shopeePush(t: TestApp, body: unknown) {
  const raw = JSON.stringify(body);
  // supertest posts to 127.0.0.1:<port>; the adapter verifies against the URL it was called on.
  return {
    raw,
    sign: (url: string) => shopeePushSignature(process.env.SHOPEE_PARTNER_KEY!, url, raw),
  };
}

export function lazadaPushHeaders(raw: string) {
  return { authorization: lazadaPushSignature(process.env.LAZADA_APP_KEY!, process.env.LAZADA_APP_SECRET!, raw), 'content-type': 'application/json' };
}

/** Register a Shopee order on the stub transport, as get_order_detail would return it. */
export function stubShopeeOrder(
  t: TestApp,
  orderSn: string,
  items: { sku: string; qty: number; price: number; modelId?: number }[],
  status = 'READY_TO_SHIP',
) {
  const orders = ((t.transport as any).__shopeeOrders ??= new Map<string, any>());
  orders.set(orderSn, {
    order_sn: orderSn,
    order_status: status,
    create_time: Math.floor(Date.now() / 1000),
    pay_time: Math.floor(Date.now() / 1000),
    buyer_user_id: 4242,
    buyer_username: 'shopee_buyer',
    item_list: items.map((it, i) => ({
      item_id: 9000 + i,
      model_id: it.modelId ?? 8000 + i,
      model_sku: it.sku,
      model_quantity_purchased: it.qty,
      model_discounted_price: it.price,
    })),
  });
  t.transport.on('/api/v2/order/get_order_detail', (_req, url) => ({
    response: { order_list: [orders.get(url.searchParams.get('order_sn_list'))].filter(Boolean) },
  }));
}

/** Register a Lazada order (one order item per unit). */
export function stubLazadaOrder(t: TestApp, orderId: string, lines: { sku: string; price: number }[], status = 'pending') {
  const orders = ((t.transport as any).__lazadaOrders ??= new Map<string, any>());
  orders.set(orderId, {
    order: { order_id: Number(orderId), created_at: new Date().toISOString(), statuses: [status], customer_first_name: 'Lazada', buyer_id: 5151 },
    items: lines.map((l, i) => ({ order_item_id: Number(orderId) * 10 + i, sku: l.sku, paid_price: l.price.toFixed(2) })),
  });
  t.transport
    .on('/order/items/get', (_r, url) => ({ code: '0', data: orders.get(url.searchParams.get('order_id'))?.items ?? [] }))
    .on('/order/get', (_r, url) => ({ code: '0', data: orders.get(url.searchParams.get('order_id'))?.order }));
}

export async function unitsOf(t: TestApp, orderId: number) {
  return t.prisma.esimUnit.findMany({
    where: { orderItem: { orderId } },
    include: { attempts: { orderBy: { attemptNo: 'asc' } }, deliveries: true, refundUnits: true },
    orderBy: [{ orderItemId: 'asc' }, { unitIndex: 'asc' }],
  });
}

export async function websiteOrder(t: TestApp, items: { sku: string; quantity: number }[], ref = uid('WEB')) {
  const quote = (await t.http.post('/website/quote').send({ items }).expect(201)).body;
  const res = await t.http
    .post('/website/orders')
    .send({ orderRef: ref, buyer: { name: 'Test Buyer', email: 'buyer@example.com' }, items, payment: { pspRef: `psp_${ref}`, amountMyr: quote.totalMyr, feeMyr: 1.0 } })
    .expect(201);
  return { ref, orderId: res.body.orderId as number, total: quote.totalMyr as number };
}

/**
 * Take the queued provider webhooks for one order (other orders' events are posted normally,
 * so tests sharing the mock provider do not see each other's events).
 */
export async function takeEventsFor(t: TestApp, orderId: number): Promise<any[]> {
  const keys = new Set(
    (await t.prisma.purchaseAttempt.findMany({ where: { unit: { orderItem: { orderId } } }, select: { idempotencyKey: true } })).map((a) => a.idempotencyKey),
  );
  const mine: any[] = [];
  for (const body of t.provider.takeWebhooks() as any[]) {
    if (keys.has(body.data?.idempotencyKey)) mine.push(body);
    else await t.http.post('/webhooks/provider').send(body);
  }
  return mine;
}
