/**
 * Simulates a marketplace order against the RUNNING server (make start), through the same path a
 * real one takes: signed push → order fetched from the marketplace API → eSIMs bought from the
 * provider → QR delivered by chat → profit.
 *
 *   npx tsx scripts/simulate.ts shopee [--sku=TH-D-1GB-5D] [--qty=2]
 *   npx tsx scripts/simulate.ts lazada [--sku=SG-P-10GB-5D] [--qty=2]
 *
 * Needs CHANNEL_MODE=stub (the default): /sandbox puts the fake order "on" the marketplace first.
 * Reads the same environment as the server; BASE_URL overrides http://localhost:$PORT.
 */
import { existsSync } from 'node:fs';
import { lazadaPushSignature } from '../src/channels/lazada.adapter';
import { shopeePushSignature } from '../src/channels/shopee.adapter';
import { loadConfig } from '../src/config';

if (existsSync('.env')) process.loadEnvFile('.env');

const args = process.argv.slice(2);
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3).trim() || undefined;
const channel = (args.find((a) => !a.startsWith('--')) ?? '').toLowerCase();
const sku = option('sku') ?? (channel === 'shopee' ? 'TH-D-1GB-5D' : 'SG-P-10GB-5D');
const quantity = Number(option('qty') ?? 2);
if ((channel !== 'shopee' && channel !== 'lazada') || !Number.isInteger(quantity) || quantity < 1) {
  console.error('usage: tsx scripts/simulate.ts shopee|lazada [--sku=SKU] [--qty=N]');
  process.exit(2);
}
const config = loadConfig();
const base = (process.env.BASE_URL || `http://localhost:${config.port}`).replace(/\/$/, '');

const step = (s: string) => console.log(`\n\x1b[1m▶ ${s}\x1b[0m`);
const show = (label: string, v: unknown) => console.log(`  ${label}:`, typeof v === 'string' ? v : JSON.stringify(v));

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, raw?: string) {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(config.adminApiKey ? { 'x-admin-key': config.adminApiKey } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch {
    console.error(`\nCannot reach the server at ${base}. Start it first in another terminal: make start`);
    process.exit(1);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`\n${method} ${path} → HTTP ${res.status}`, JSON.stringify(json));
    process.exit(1);
  }
  return json as any;
}

async function main() {
  const name = channel === 'shopee' ? 'Shopee' : 'Lazada';
  step(`1. A buyer orders ${quantity} × ${sku} on ${name} (fake order put on the stub marketplace)`);
  const fake = await call('POST', `/sandbox/${channel}/orders`, { items: [{ sku, quantity }] });
  show(`${name} order id`, fake.orderId);
  show('price each (MYR)', fake.lines[0].priceMyr);

  step(`2. ${name} pushes "new order" to our webhook, signed the way ${name} signs it`);
  const now = Math.floor(Date.now() / 1000);
  const path = `/webhooks/${channel}`;
  const raw =
    channel === 'shopee'
      ? JSON.stringify({ code: 3, shop_id: Number(config.shopee.shopId), timestamp: now, data: { ordersn: fake.orderId, status: 'READY_TO_SHIP', update_time: now } })
      : JSON.stringify({ seller_id: '100001', message_type: 0, data: { trade_order_id: fake.orderId, order_status: 'pending', status_update_time: now }, timestamp: now, site: 'lazada_my' });
  const signature =
    channel === 'shopee'
      ? shopeePushSignature(config.shopee.partnerKey, base + path, raw)
      : lazadaPushSignature(config.lazada.appKey, config.lazada.appSecret, raw);
  const push = () => call('POST', path, undefined, { authorization: signature }, raw);
  const pushed = await push();
  show('webhook reply', pushed);
  if (!pushed.orderId) {
    console.error('\nThe push did not create an order (see the reply above).');
    process.exit(1);
  }

  step('3. Background work: buy one eSIM per unit from the (mock) provider, then deliver the QR codes');
  let order: any;
  for (let i = 0; i < 5; i++) {
    await call('POST', '/admin/workers/run');
    order = await call('GET', `/admin/orders/${pushed.orderId}`);
    const units = order.items.flatMap((it: any) => it.units);
    if (units.every((u: any) => u.deliveries?.some((d: any) => d.status === 'SENT'))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  show('order status', order.status);
  let n = 0;
  for (const it of order.items)
    for (const u of it.units)
      show(`  eSIM ${++n} (${it.sellerSku})`, `${u.status} iccid=${u.iccid ?? '-'} delivery=${u.deliveries?.map((d: any) => d.status).join(',') || 'none'}`);

  step('4. Profit for this order (estimated fees until the marketplace settles)');
  const p = await call('GET', `/admin/orders/${pushed.orderId}/profit`);
  show('profit', { revenueMyr: p.revenue.amountMyr, basis: p.revenue.basis, esimCostMyr: p.esimCostMyr, profitMyr: p.profitMyr, marginPct: p.marginPct });

  step(`5. ${name} sends the same push again (marketplaces retry): no second order, no extra eSIM`);
  const again = await push();
  await call('POST', '/admin/workers/run');
  const after = await call('GET', `/admin/orders/${pushed.orderId}`);
  show('webhook reply', again);
  show('eSIMs on the order', after.items.flatMap((it: any) => it.units).length);
  console.log(`\nMore detail: curl ${base}/admin/orders/${pushed.orderId}\n`);
}

main();
