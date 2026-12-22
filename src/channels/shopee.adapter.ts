/**
 * Shopee Open Platform v2 adapter (https://open.shopee.com/developer-guide/4).
 * Field names follow the v2 API; responses are normalised into channel.types shapes.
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

export interface ShopeeCredentials {
  host: string;
  partnerId: string;
  partnerKey: string;
  shopId: string;
  accessToken: string;
}

/** Shop-level API signature: HMAC-SHA256(partner_key, partner_id + path + timestamp + access_token + shop_id). */
export function shopeeSign(c: ShopeeCredentials, path: string, timestamp: number): string {
  return createHmac('sha256', c.partnerKey)
    .update(`${c.partnerId}${path}${timestamp}${c.accessToken}${c.shopId}`)
    .digest('hex');
}

/** Push signature: Authorization header = HMAC-SHA256(partner_key, url + "|" + raw body). */
export function shopeePushSignature(partnerKey: string, url: string, rawBody: string): string {
  return createHmac('sha256', partnerKey).update(`${url}|${rawBody}`).digest('hex');
}

// Shopee order statuses after payment. UNPAID is not paid; IN_CANCEL waits for a decision.
const PAID = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED', 'TO_RETURN']);
const RETURN_DONE = new Set(['ACCEPTED', 'REFUND_PAID']);

export class ShopeeAdapter implements MarketplaceAdapter {
  readonly channel = Channel.SHOPEE;

  constructor(
    private readonly creds: ShopeeCredentials,
    private readonly transport: ChannelTransport,
    private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  verifyPush(rawBody: string, headers: Record<string, string | undefined>, url: string): boolean {
    const given = headers['authorization'] ?? '';
    const expected = shopeePushSignature(this.creds.partnerKey, url, rawBody);
    return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  }

  async getOrder(orderSn: string): Promise<NormalisedOrder> {
    const res = await this.get('/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'buyer_user_id,buyer_username,item_list,total_amount,pay_time',
    });
    const o = res.response?.order_list?.[0];
    if (!o) throw new Error(`Shopee order ${orderSn} not found`);
    const lines = (o.item_list ?? []).map((it: any) => ({
      lineRef: `${it.item_id}:${it.model_id}`,
      sellerSku: it.model_sku || it.item_sku,
      externalSkuId: String(it.model_id),
      quantity: Number(it.model_quantity_purchased),
      unitPriceMyr: Number(it.model_discounted_price ?? it.model_original_price),
    }));
    return {
      channel: Channel.SHOPEE,
      externalOrderId: o.order_sn,
      channelStatus: o.order_status,
      isPaid: PAID.has(o.order_status),
      isCancelled: o.order_status === 'CANCELLED',
      buyerName: o.buyer_username,
      buyerRef: o.buyer_user_id !== undefined ? String(o.buyer_user_id) : undefined,
      placedAt: new Date(Number(o.create_time) * 1000),
      paidAt: o.pay_time ? new Date(Number(o.pay_time) * 1000) : undefined,
      buyerPaidMyr: lines.reduce((s: number, l: any) => s + l.unitPriceMyr * l.quantity, 0),
      lines,
      raw: o,
    };
  }

  async listOrdersUpdatedSince(since: Date, until: Date): Promise<string[]> {
    const out: string[] = [];
    let cursor = '';
    do {
      const res = await this.get('/api/v2/order/get_order_list', {
        time_range_field: 'update_time',
        time_from: String(Math.floor(since.getTime() / 1000)),
        time_to: String(Math.floor(until.getTime() / 1000)),
        page_size: '100',
        cursor,
      });
      for (const o of res.response?.order_list ?? []) out.push(o.order_sn);
      cursor = res.response?.more ? res.response.next_cursor : '';
    } while (cursor);
    return out;
  }

  async listRefundsUpdatedSince(since: Date, until: Date): Promise<NormalisedRefund[]> {
    const out: NormalisedRefund[] = [];
    for (let page = 0; ; page++) {
      const res = await this.get('/api/v2/returns/get_return_list', {
        page_no: String(page),
        page_size: '50',
        update_time_from: String(Math.floor(since.getTime() / 1000)),
        update_time_to: String(Math.floor(until.getTime() / 1000)),
      });
      for (const r of res.response?.return ?? []) {
        out.push({
          channel: Channel.SHOPEE,
          externalOrderId: r.order_sn,
          externalRefundId: r.return_sn,
          kind: 'RETURN',
          isCompleted: RETURN_DONE.has(r.status),
          buyerRefundMyr: Number(r.refund_amount),
          lines: (r.item ?? []).map((it: any) => ({
            sellerSku: it.variation_sku || it.item_sku,
            lineRef: `${it.item_id}:${it.model_id}`,
            quantity: Number(it.amount),
          })),
          reason: r.reason,
          raw: r,
        });
      }
      if (!res.response?.more) break;
    }
    return out;
  }

  /**
   * payment/get_escrow_detail: `order_income.escrow_amount` is what Shopee releases to us after
   * commission, service and transaction fees, and after any return refund. We store that one
   * number (the breakdown is kept in raw) so summing entries never double counts.
   */
  async getFinanceEntries(orderSn: string): Promise<NormalisedFinanceEntry[]> {
    const res = await this.get('/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
    const income = res.response?.order_income;
    if (!income || income.escrow_amount === undefined) return [];
    return [
      {
        type: 'ESCROW_AMOUNT',
        amountMyr: Number(income.escrow_amount),
        externalRef: `escrow:${orderSn}`,
        occurredAt: new Date(),
        raw: income,
      },
    ];
  }

  async updatePrice(v: { externalItemId: string | null; externalSkuId: string | null; priceMyr: number }) {
    if (!v.externalItemId || !v.externalSkuId) throw new Error('Variation not yet created on Shopee (no item_id/model_id)');
    const res = await this.post('/api/v2/product/update_price', {
      item_id: Number(v.externalItemId),
      price_list: [{ model_id: Number(v.externalSkuId), original_price: v.priceMyr }],
    });
    if (res.error) throw new Error(`Shopee update_price: ${res.error} ${res.message ?? ''}`);
  }

  /** eSIMs are digital: we hand the QR to the buyer through Shopee chat. */
  async sendEsim(p: EsimDeliveryPayload) {
    if (!p.buyerRef) throw new Error('No Shopee buyer_user_id to message');
    await this.post('/api/v2/sellerchat/send_message', {
      to_id: Number(p.buyerRef),
      message_type: 'text',
      content: {
        text: `Your eSIM for order ${p.orderExternalId} (${p.productName}). ICCID ${p.iccid}. Install: ${p.installUrl}`,
      },
    });
  }

  // -- signed request helpers ------------------------------------------------------------------

  private commonParams(path: string): Record<string, string> {
    const timestamp = this.nowSeconds();
    return {
      partner_id: this.creds.partnerId,
      timestamp: String(timestamp),
      access_token: this.creds.accessToken,
      shop_id: this.creds.shopId,
      sign: shopeeSign(this.creds, path, timestamp),
    };
  }

  private get(path: string, params: Record<string, string>) {
    const qs = new URLSearchParams({ ...this.commonParams(path), ...params });
    return this.transport.send({ method: 'GET', url: `${this.creds.host}${path}?${qs}` });
  }

  private post(path: string, body: unknown) {
    const qs = new URLSearchParams(this.commonParams(path));
    return this.transport.send({ method: 'POST', url: `${this.creds.host}${path}?${qs}`, body });
  }
}
