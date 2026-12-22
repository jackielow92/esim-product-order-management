/**
 * In-memory stand-in for the provider, faithful to the parts of the contract we depend on:
 *  - create is idempotent per idempotencyKey (same key ⇒ same orderNo, one eSIM);
 *  - the eSIM is *not* in the create response; it comes later as a signed eventType 1 webhook;
 *  - failures can be injected: lost responses (timeouts after the provider did the work),
 *    rate limits, rejections, and failed issues (eventType 1 with code 5044).
 * Webhooks are queued, not sent: tests and the demo decide when (and how many times) to
 * deliver them, which is how duplicates and out-of-order arrival are exercised.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { ProviderProductInfo } from '../catalogue/catalogue';
import { signProviderPayload } from './signature';
import { CreateOrderRequest, ProviderApi, ProviderError, ProviderOrderInfo, classifyProviderError } from './provider.types';

interface MockOrder {
  orderNo: string;
  req: CreateOrderRequest;
  info?: ProviderOrderInfo;
  failedCode?: string;
}

type Injected =
  | { type: 'lostResponse' } // provider processes the order but the caller sees a timeout
  | { type: 'networkError' } // request never reached the provider
  | { type: 'error'; code: string; subCode?: string };

export class MockProvider implements ProviderApi {
  readonly orders = new Map<string, MockOrder>(); // by idempotencyKey
  readonly createCalls: CreateOrderRequest[] = [];
  private readonly queue: Record<string, unknown>[] = [];
  private readonly injected: Injected[] = [];
  private readonly issueFailures: string[] = [];
  private seq = 0;

  constructor(
    private readonly webhookSecret: string,
    private products: ProviderProductInfo[] = [],
    private readonly now: () => Date = () => new Date(),
  ) {}

  setProducts(products: ProviderProductInfo[]) {
    this.products = products;
  }

  /** The next create calls fail in the given ways, in order. */
  inject(...failures: Injected[]) {
    this.injected.push(...failures);
  }

  /** The next issued eSIMs fail with these webhook codes (e.g. "5044" no card available). */
  failNextIssue(...codes: string[]) {
    this.issueFailures.push(...codes);
  }

  async listProducts(pageNum: number, pageSize: number) {
    const start = (pageNum - 1) * pageSize;
    return { total: this.products.length, list: this.products.slice(start, start + pageSize) };
  }

  async createOrder(req: CreateOrderRequest): Promise<{ orderNo: string }> {
    this.createCalls.push({ ...req });
    const fault = this.injected.shift();
    if (fault?.type === 'networkError')
      throw new ProviderError('NETWORK', undefined, 'connect ECONNRESET', 'RETRY_SAME_KEY');
    if (fault?.type === 'error')
      throw new ProviderError(fault.code, fault.subCode, `mock error ${fault.code}/${fault.subCode ?? ''}`, classifyProviderError(fault.code, fault.subCode));

    const existing = this.orders.get(req.idempotencyKey);
    if (existing) {
      if (fault?.type === 'lostResponse') throw new ProviderError('NETWORK', undefined, 'timeout', 'RETRY_SAME_KEY');
      return { orderNo: existing.orderNo }; // idempotent replay: no second eSIM
    }
    if (!this.products.some((p) => p.productCode === req.productCode))
      throw new ProviderError('5000', '4001', 'Product does not exist', 'REJECTED');

    // Globally unique like the real provider's (several mock instances share one database in tests).
    const orderNo = `PV${this.now().toISOString().replace(/\D/g, '').slice(0, 14)}${String(++this.seq).padStart(4, '0')}${randomInt(1e6)}`;
    const order: MockOrder = { orderNo, req };
    this.orders.set(req.idempotencyKey, order);

    const failCode = this.issueFailures.shift();
    if (failCode) {
      order.failedCode = failCode;
      this.enqueue({
        code: failCode,
        msg: 'issue failed',
        timestamp: this.ts(),
        data: { eventType: 1, businessType: 'ESIM', idempotencyKey: req.idempotencyKey, orderInfo: { orderNo, channelOrderNo: req.channelOrderNo } },
      });
    } else {
      const n = String(randomInt(1e4)).padStart(4, '0');
      const iccid = `8997250${String(randomInt(1e12)).padStart(12, '0')}`;
      const qr = `LPA:1$rsp.provider.example$${randomUUID().replace(/-/g, '').toUpperCase()}`;
      const latest = new Date(this.now().getTime() + 60 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      order.info = {
        orderNo,
        channelOrderNo: req.channelOrderNo,
        productCode: req.productCode,
        orderType: 'MULTIPLEMONTHS_AUTO',
        orderStatus: 'NOTACTIVE',
        profileStatus: 'nodownload',
        latestActivationTime: latest,
        createdTime: this.ts(),
        qrCode: qr,
        cardInfo: { iccid, imsi: `26003661512${n}`, msisdn: `8373${n}` },
      };
      this.enqueue({
        code: '0000',
        msg: 'success',
        timestamp: this.ts(),
        data: {
          eventType: 1,
          businessType: 'ESIM',
          idempotencyKey: req.idempotencyKey,
          orderInfo: {
            orderNo,
            channelOrderNo: req.channelOrderNo,
            iccid,
            qrCode: qr,
            imsi: order.info.cardInfo!.imsi,
            msisdn: order.info.cardInfo!.msisdn,
            latestActivationTime: latest,
            createdTime: this.ts(),
            orderType: 'MULTIPLEMONTHS_AUTO',
          },
        },
      });
    }
    if (fault?.type === 'lostResponse') throw new ProviderError('NETWORK', undefined, 'timeout', 'RETRY_SAME_KEY');
    return { orderNo };
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]> {
    return [...this.orders.values()]
      .filter((o) => o.info)
      .map((o) => o.info!)
      .filter(
        (i) =>
          (q.orderNo && i.orderNo === q.orderNo) ||
          (q.channelOrderNo && i.channelOrderNo === q.channelOrderNo) ||
          (q.iccid && i.cardInfo?.iccid === q.iccid),
      );
  }

  /** Signed eventType 5 (order status changed) for an issued eSIM, queued like the others. */
  orderStatusChanged(orderNo: string, orderStatus: string): Record<string, unknown> {
    const order = [...this.orders.values()].find((o) => o.orderNo === orderNo);
    if (!order?.info) throw new Error(`mock: unknown order ${orderNo}`);
    order.info.orderStatus = orderStatus;
    return this.enqueue({
      code: '0000',
      msg: 'success',
      timestamp: this.ts(),
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [{ orderNo, channelOrderNo: order.req.channelOrderNo, iccid: order.info.cardInfo?.iccid, orderStatus, statusChangeTime: this.ts() }],
      },
    });
  }

  /** Signed eventType 4 (profile status changed). */
  profileChanged(orderNo: string, state: string): Record<string, unknown> {
    const order = [...this.orders.values()].find((o) => o.orderNo === orderNo);
    if (!order?.info) throw new Error(`mock: unknown order ${orderNo}`);
    return this.enqueue({
      code: '0000',
      msg: 'success',
      timestamp: this.ts(),
      data: {
        eventType: 4,
        businessType: 'ESIM',
        data: [{ iccid: order.info.cardInfo?.iccid, state, installDevice: 'iPhone 16 Pro', installCount: '1', installTime: this.ts(), updateTime: this.ts(), iccidOrderList: [orderNo] }],
      },
    });
  }

  /** Removes and returns queued webhook bodies (already signed). */
  takeWebhooks(): Record<string, unknown>[] {
    return this.queue.splice(0, this.queue.length);
  }

  private enqueue(body: Record<string, unknown>) {
    const signed = { ...body, sign: signProviderPayload(body, this.webhookSecret) };
    this.queue.push(signed);
    return signed;
  }

  private ts() {
    return this.now().toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}
