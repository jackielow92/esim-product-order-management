/**
 * Real HTTP client for the provider (§1, §3). Not exercised against a live sandbox (none is
 * provided); the mock provider implements the same interface for tests and the demo.
 */
import { ProviderProductInfo } from '../catalogue/catalogue';
import {
  CreateOrderRequest,
  ProviderApi,
  ProviderError,
  ProviderOrderInfo,
  classifyProviderError,
} from './provider.types';

interface Envelope<T> {
  code: string;
  msg: string;
  subCode?: string;
  subMsg?: string;
  data: T;
}

export class HttpProviderClient implements ProviderApi {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly accountId: string,
    private readonly secret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  async listProducts(pageNum: number, pageSize: number) {
    return this.call<{ total: number; list: ProviderProductInfo[] }>('/eSIMApi/v2/products/list', { pageNum, pageSize });
  }

  async createOrder(req: CreateOrderRequest) {
    return this.call<{ orderNo: string }>('/eSIMApi/v2/order/create', req);
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]> {
    return (await this.call<{ list: ProviderOrderInfo[] }>('/eSIMApi/v2/order/orders', q)).list;
  }

  /** Token is cached for its lifetime (24h) minus a margin, and renewed on 2003/2004. */
  private async accessToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const res = await this.post<{ accessToken: string; expires: number }>('/oauth/token', {
      accountId: this.accountId,
      secret: this.secret,
    });
    if (res.code !== '0000') throw new ProviderError(res.code, res.subCode, `token: ${res.msg}`, 'RETRY_SAME_KEY');
    this.token = { value: res.data.accessToken, expiresAt: Date.now() + (res.data.expires - 300) * 1000 };
    return this.token.value;
  }

  private async call<T>(path: string, body: unknown, retriedAuth = false): Promise<T> {
    const token = await this.accessToken();
    const res = await this.post<T>(path, body, token);
    if (res.code === '0000') return res.data;
    if ((res.code === '2003' || res.code === '2004') && !retriedAuth) {
      await this.accessToken(true);
      return this.call<T>(path, body, true);
    }
    throw new ProviderError(
      res.code,
      res.subCode,
      `${path}: ${res.msg}${res.subMsg ? ` / ${res.subMsg}` : ''}`,
      classifyProviderError(res.code, res.subCode),
    );
  }

  private async post<T>(path: string, body: unknown, token?: string): Promise<Envelope<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.baseUrl + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) throw new ProviderError(String(response.status), undefined, `HTTP ${response.status}`, 'RETRY_SAME_KEY');
      return (await response.json()) as Envelope<T>;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      // Timeout / network error: we do not know whether the provider acted on it.
      throw new ProviderError('NETWORK', undefined, `${path}: ${(e as Error).message}`, 'RETRY_SAME_KEY');
    } finally {
      clearTimeout(timer);
    }
  }
}
