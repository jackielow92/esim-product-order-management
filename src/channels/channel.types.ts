/** Channel-neutral shapes the order, refund and finance services work with. */
import { Channel } from '@prisma/client';

export interface NormalisedOrderLine {
  /** Channel's line id; unique within the order. */
  lineRef: string;
  /** Our seller SKU (Shopee model_sku / Lazada SellerSku / website sku). */
  sellerSku: string;
  externalSkuId?: string;
  quantity: number;
  /** What the buyer pays per unit, after seller discounts. */
  unitPriceMyr: number;
}

export interface NormalisedOrder {
  channel: Channel;
  externalOrderId: string;
  channelStatus: string;
  /** Paid and ready to fulfil (Shopee READY_TO_SHIP, Lazada pending, website paid). */
  isPaid: boolean;
  /** Cancelled on the channel. */
  isCancelled: boolean;
  buyerName?: string;
  buyerEmail?: string;
  buyerRef?: string;
  placedAt: Date;
  paidAt?: Date;
  buyerPaidMyr: number;
  lines: NormalisedOrderLine[];
  raw?: unknown;
}

/** A return / refund the channel reports for some lines of an order. */
export interface NormalisedRefund {
  channel: Channel;
  externalOrderId: string;
  externalRefundId: string;
  kind: 'CANCELLATION' | 'RETURN';
  /** Final: the platform has refunded the buyer (or decided to). */
  isCompleted: boolean;
  buyerRefundMyr: number;
  /** Units to refund per seller SKU; empty = the whole order. */
  lines: { sellerSku: string; lineRef?: string; quantity: number }[];
  reason?: string;
  raw?: unknown;
}

export interface NormalisedFinanceEntry {
  type: string;
  amountMyr: number;
  externalRef: string;
  occurredAt: Date;
  raw?: unknown;
}

export interface EsimDeliveryPayload {
  orderExternalId: string;
  buyerRef?: string | null;
  recipient?: string | null;
  iccid: string;
  qrCode: string;
  productName: string;
  installUrl: string;
}

/** Everything the core needs from a marketplace. */
export interface MarketplaceAdapter {
  readonly channel: Channel;
  verifyPush(rawBody: string, headers: Record<string, string | undefined>, url: string): boolean;
  getOrder(externalOrderId: string): Promise<NormalisedOrder>;
  listOrdersUpdatedSince(since: Date, until: Date): Promise<string[]>;
  listRefundsUpdatedSince(since: Date, until: Date): Promise<NormalisedRefund[]>;
  getFinanceEntries(externalOrderId: string): Promise<NormalisedFinanceEntry[]>;
  updatePrice(v: { externalItemId: string | null; externalSkuId: string | null; sellerSku: string; priceMyr: number }): Promise<void>;
  sendEsim(payload: EsimDeliveryPayload): Promise<void>;
}

export const MARKETPLACE_ADAPTERS = Symbol('MARKETPLACE_ADAPTERS');
export type AdapterMap = Partial<Record<Channel, MarketplaceAdapter>>;
