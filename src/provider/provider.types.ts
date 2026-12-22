/** Types and error model for the upstream eSIM provider API (docs/provider-api.md). */
import { ProviderProductInfo } from '../catalogue/catalogue';

export interface CreateOrderRequest {
  productCode: string;
  channelOrderNo: string;
  idempotencyKey: string;
  startDate?: string;
  email?: string;
}

export interface ProviderOrderInfo {
  orderNo: string;
  channelOrderNo: string;
  productCode?: string;
  orderType?: string;
  orderStatus?: string;
  profileStatus?: string;
  activatedStartTime?: string;
  activatedEndTime?: string;
  latestActivationTime?: string;
  createdTime?: string;
  qrCode?: string;
  cardInfo?: { iccid?: string; imsi?: string; msisdn?: string };
}

export interface ProviderApi {
  listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: ProviderProductInfo[] }>;
  /** Asynchronous: the eSIM arrives on the webhook (eventType 1). */
  createOrder(req: CreateOrderRequest): Promise<{ orderNo: string }>;
  findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]>;
}

export const PROVIDER_API = Symbol('PROVIDER_API');

/**
 * How the caller must react to an error from POST /order/create.
 *  - RETRY_SAME_KEY: outcome unknown or transient (timeout, 0429, 2000, "still processing").
 *    Re-send later with the *same* idempotency key; the provider will not buy twice.
 *  - HOLD: our account cannot buy right now (balance too low, currency). Re-send later with the
 *    same key and alert a human.
 *  - REJECTED: the provider refused the request; nothing was bought.
 */
export type ProviderErrorKind = 'RETRY_SAME_KEY' | 'HOLD' | 'REJECTED';

export class ProviderError extends Error {
  constructor(
    readonly code: string,
    readonly subCode: string | undefined,
    message: string,
    readonly kind: ProviderErrorKind,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Map an envelope error (public code + business subCode) to what the caller should do. */
export function classifyProviderError(code: string, subCode?: string): ProviderErrorKind {
  if (code === '0429' || code === '2000') return 'RETRY_SAME_KEY';
  if (code === '5000') {
    switch (subCode) {
      case '5000': // order with this idempotency key still processing
        return 'RETRY_SAME_KEY';
      case '4010': // balance too low
      case '5013': // account currency not configured
        return 'HOLD';
      default: // 4001 no product, 4009 no price, 4013 not on sale, ...
        return 'REJECTED';
    }
  }
  if (code === '2003' || code === '2004') return 'RETRY_SAME_KEY'; // token: the client refreshes
  return 'REJECTED'; // 1003/1004 parameter errors, 2001 permission
}

/** Webhook eventType 1 failure codes worth a new attempt (new key) after a pause. */
export const RETRYABLE_ISSUE_FAILURES = new Set(['5044', '4000', '4010']);
