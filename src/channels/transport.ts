/** HTTP transport for marketplace APIs, swappable so adapters can be tested without network. */
export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  /** Form/JSON body; the adapter decides the encoding. */
  body?: unknown;
  form?: Record<string, string>;
}

export interface ChannelTransport {
  send(req: HttpRequest): Promise<any>;
}

/** Real transport (CHANNEL_MODE=live). */
export class FetchTransport implements ChannelTransport {
  async send(req: HttpRequest) {
    const init: RequestInit = { method: req.method, headers: { ...(req.headers ?? {}) } };
    if (req.form) {
      init.body = new URLSearchParams(req.form).toString();
      (init.headers as Record<string, string>)['Content-Type'] = 'application/x-www-form-urlencoded;charset=utf-8';
    } else if (req.body !== undefined) {
      init.body = JSON.stringify(req.body);
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    }
    const res = await fetch(req.url, init);
    const json = await res.json();
    if (!res.ok) throw new Error(`${req.method} ${req.url} → HTTP ${res.status}: ${JSON.stringify(json)}`);
    return json;
  }
}

/**
 * Stub transport (CHANNEL_MODE=stub, tests, demo): records every request and answers from
 * registered handlers keyed by API path. Unhandled calls get an empty success.
 */
export class StubTransport implements ChannelTransport {
  readonly requests: HttpRequest[] = [];
  private readonly handlers = new Map<string, (req: HttpRequest, url: URL) => unknown>();

  on(path: string, handler: (req: HttpRequest, url: URL) => unknown) {
    this.handlers.set(path, handler);
    return this;
  }

  async send(req: HttpRequest) {
    this.requests.push(req);
    const url = new URL(req.url);
    for (const [path, handler] of this.handlers) if (url.pathname.endsWith(path)) return handler(req, url);
    return {};
  }

  requestsTo(path: string) {
    return this.requests.filter((r) => new URL(r.url).pathname.endsWith(path));
  }
}
