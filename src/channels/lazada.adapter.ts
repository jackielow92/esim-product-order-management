/**
 * Lazada Open Platform adapter (https://open.lazada.com/apps/doc/api), Malaysia gateway.
 * Requests are fully built and signed; the transport decides whether they hit the network.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Channel } from '@prisma/client';
import {
  EsimDeliveryPayload,
  MarketplaceAdapter,
  NormalisedFinanceEntry,
  NormalisedOrder,
  NormalisedRefund,
} from './channel.types';
import { ChannelTransport } from './transport';

export interface LazadaCredentials {
  host: string;
  appKey: string;
  appSecret: string;
  accessToken: string;
}

/**
 * API signature: sort all parameters (except sign) by name, concatenate apiPath + k1v1k2v2…,
 * HMAC-SHA256 with the app secret, uppercase hex.
 */
export function lazadaSign(secret: string, apiPath: string, params: Record<string, string>): string {
  const base = Object.keys(params)
    .filter((k) => k !== 'sign')
    .sort()
    .reduce((s, k) => s + k + params[k], apiPath);
  return createHmac('sha256', secret).update(base, 'utf8').digest('hex').toUpperCase();
}

/** Push signature: Authorization header = HMAC-SHA256(app_secret, app_key + raw body). */
export function lazadaPushSignature(appKey: string, appSecret: string, rawBody: string): string {
  return createHmac('sha256', appSecret).update(appKey + rawBody).digest('hex');
}

const PAID = new Set(['pending', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'confirmed']);
const REVERSE_DONE = new Set(['REFUND_SUCCESS', 'REFUND_PAID', 'CANCEL_SUCCESS', 'REQUEST_COMPLETE']);
const xmlEscape = (s: string) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

export class LazadaAdapter implements MarketplaceAdapter {
  readonly channel = Channel.LAZADA;

  constructor(
    private readonly creds: LazadaCredentials,
    private readonly transport: ChannelTransport,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  verifyPush(rawBody: string, headers: Record<string, string | undefined>): boolean {
    const given = (headers['authorization'] ?? '').toLowerCase();
    const expected = lazadaPushSignature(this.creds.appKey, this.creds.appSecret, rawBody);
    return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  }

  /** /order/get + /order/items/get. Lazada returns one order item per unit (quantity 1). */
  async getOrder(orderId: string): Promise<NormalisedOrder> {
    const [o, items] = await Promise.all([
      this.call('GET', '/order/get', { order_id: orderId }),
      this.call('GET', '/order/items/get', { order_id: orderId }),
    ]);
    const order = o.data;
    if (!order) throw new Error(`Lazada order ${orderId} not found`);
    const statuses: string[] = order.statuses ?? [];
    const lines = (items.data ?? []).map((it: any) => ({
      lineRef: String(it.order_item_id),
      sellerSku: it.sku,
      externalSkuId: it.sku_id !== undefined ? String(it.sku_id) : undefined,
      quantity: 1,
      unitPriceMyr: Number(it.paid_price ?? it.item_price),
    }));
    return {
      channel: Channel.LAZADA,
      externalOrderId: String(order.order_id),
      channelStatus: statuses.join(','),
      isPaid: statuses.some((s) => PAID.has(s)),
      isCancelled: statuses.length > 0 && statuses.every((s) => s === 'canceled'),
      buyerName: [order.customer_first_name, order.customer_last_name].filter(Boolean).join(' ') || undefined,
      buyerRef: order.buyer_id !== undefined ? String(order.buyer_id) : undefined,
      placedAt: new Date(order.created_at),
      paidAt: order.updated_at ? new Date(order.updated_at) : undefined,
      buyerPaidMyr: lines.reduce((s: number, l: any) => s + l.unitPriceMyr, 0),
      lines,
      raw: { order, items: items.data },
    };
  }

  async listOrdersUpdatedSince(since: Date, until: Date): Promise<string[]> {
    const out: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const res = await this.call('GET', '/orders/get', {
        update_after: since.toISOString(),
        update_before: until.toISOString(),
        sort_by: 'updated_at',
        limit: '100',
        offset: String(offset),
      });
      const orders = res.data?.orders ?? [];
      for (const o of orders) out.push(String(o.order_id));
      if (orders.length < 100) break;
    }
    return out;
  }

  /** Reverse orders (cancellations, refund-only and returns) updated in the window. */
  async listRefundsUpdatedSince(since: Date, until: Date): Promise<NormalisedRefund[]> {
    const out: NormalisedRefund[] = [];
    for (let page = 1; ; page++) {
      const res = await this.call('GET', '/reverse/getreverseordersforseller', {
        page_no: String(page),
        page_size: '50',
        modified_from: String(since.getTime()),
        modified_to: String(until.getTime()),
      });
      const items = res.result?.items ?? res.data?.items ?? [];
      for (const r of items) {
        const lines = r.reverse_order_lines ?? [];
        out.push({
          channel: Channel.LAZADA,
          externalOrderId: String(r.trade_order_id),
          externalRefundId: String(r.reverse_order_id),
          kind: r.request_type === 'CANCEL' ? 'CANCELLATION' : 'RETURN',
          isCompleted: lines.length > 0 && lines.every((l: any) => REVERSE_DONE.has(l.reverse_status)),
          // Lazada reports refund amounts per line, in cents of the order currency.
          buyerRefundMyr: lines.reduce((s: number, l: any) => s + Number(l.refund_amount ?? 0), 0) / 100,
          lines: lines.map((l: any) => ({ sellerSku: l.seller_sku_id, lineRef: String(l.trade_order_line_id), quantity: 1 })),
          reason: lines[0]?.reason_text,
          raw: r,
        });
      }
      if (items.length < 50) break;
    }
    return out;
  }

  /**
   * /finance/transaction/details/get: every credit and debit Lazada posts for the order
   * (item price credit, commission, payment fee, reversals…). The sum is our payout.
   */
  async getFinanceEntries(orderId: string): Promise<NormalisedFinanceEntry[]> {
    const end = new Date(this.nowMs());
    const start = new Date(end.getTime() - 180 * 86400_000);
    const res = await this.call('GET', '/finance/transaction/details/get', {
      trade_order_id: orderId,
      start_time: start.toISOString().slice(0, 10),
      end_time: end.toISOString().slice(0, 10),
      limit: '500',
    });
    return (res.data ?? []).map((t: any) => ({
      type: t.fee_name || t.transaction_type,
      amountMyr: Number(String(t.amount).replace(/,/g, '')),
      externalRef: String(t.transaction_number),
      occurredAt: new Date(t.transaction_date),
      raw: t,
    }));
  }

  async updatePrice(v: { externalItemId: string | null; externalSkuId: string | null; sellerSku: string; priceMyr: number }) {
    const sku =
      (v.externalItemId ? `<ItemId>${xmlEscape(v.externalItemId)}</ItemId>` : '') +
      (v.externalSkuId ? `<SkuId>${xmlEscape(v.externalSkuId)}</SkuId>` : '') +
      `<SellerSku>${xmlEscape(v.sellerSku)}</SellerSku><Price>${v.priceMyr.toFixed(2)}</Price>`;
    const payload = `<Request><Product><Skus><Sku>${sku}</Sku></Skus></Product></Request>`;
    const res = await this.call('POST', '/product/price_quantity/update', { payload });
    if (res.code && res.code !== '0') throw new Error(`Lazada price update: ${res.code} ${res.message ?? ''}`);
  }

  /** Hand the QR to the buyer through Lazada IM. */
  async sendEsim(p: EsimDeliveryPayload) {
    await this.call('POST', '/im/message/send', {
      session_id: p.buyerRef ?? '',
      template_id: '1',
      txt: `Your eSIM for order ${p.orderExternalId} (${p.productName}). ICCID ${p.iccid}. Install: ${p.installUrl}`,
    });
  }

  private call(method: 'GET' | 'POST', apiPath: string, params: Record<string, string>) {
    const all: Record<string, string> = {
      app_key: this.creds.appKey,
      timestamp: String(this.nowMs()),
      sign_method: 'sha256',
      access_token: this.creds.accessToken,
      ...params,
    };
    all.sign = lazadaSign(this.creds.appSecret, apiPath, all);
    const url = `${this.creds.host}${apiPath}`;
    return method === 'GET'
      ? this.transport.send({ method, url: `${url}?${new URLSearchParams(all)}` })
      : this.transport.send({ method, url, form: all });
  }
}
