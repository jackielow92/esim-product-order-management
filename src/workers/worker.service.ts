/**
 * Background work, run in-process on an interval (WORKERS_ENABLED) and on demand through
 * POST /admin/workers/run. Every step is idempotent and safe to run concurrently with webhooks;
 * a production deployment would run this in a separate process (or a queue) instead.
 */
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config';
import { AdapterMap, MARKETPLACE_ADAPTERS } from '../channels/channel.types';
import { DeliveryService } from '../delivery/delivery.service';
import { FulfilmentService } from '../fulfilment/fulfilment.service';
import { ProviderWebhookService } from '../fulfilment/provider-webhook.service';
import { MarketplaceSyncService } from '../orders/marketplace-sync.service';
import { PricingService } from '../pricing/pricing.service';
import { MockProvider } from '../provider/mock-provider';
import { PROVIDER_API, ProviderApi } from '../provider/provider.types';

@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger(WorkerService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private lastPoll = new Date(Date.now() - 3600_000);

  constructor(
    private readonly fulfilment: FulfilmentService,
    private readonly webhooks: ProviderWebhookService,
    private readonly delivery: DeliveryService,
    private readonly pricing: PricingService,
    private readonly marketplaces: MarketplaceSyncService,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: AdapterMap,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.workersEnabled) return;
    this.timers.push(setInterval(() => void this.tick().catch((e) => this.log.error(e)), 5_000));
    this.timers.push(setInterval(() => void this.slowTick().catch((e) => this.log.error(e)), 5 * 60_000));
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval);
  }

  /** Frequent work: buy, deliver, re-apply failed events, push prices. */
  async tick() {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const fulfilment = await this.fulfilment.run();
      const webhooks = await this.flushMockProvider();
      const delivered = await this.delivery.deliverPending();
      const reprocessed = await this.webhooks.reprocessFailed();
      const prices = await this.pricing.processPushJobs(this.adapters);
      return { fulfilment, mockWebhooks: webhooks, delivered, reprocessed, prices };
    } finally {
      this.running = false;
    }
  }

  /** Slow work: lost-webhook reconciliation and marketplace polling (push fallback). */
  async slowTick() {
    const reconcile = await this.fulfilment.reconcileStale();
    const since = new Date(this.lastPoll.getTime() - 10 * 60_000); // overlap: polling is idempotent
    const now = new Date();
    const polled: Record<string, unknown> = {};
    for (const ch of ['SHOPEE', 'LAZADA'] as const) {
      polled[`${ch}.orders`] = await this.marketplaces.pollOrders(ch, since, now).catch((e) => ({ error: (e as Error).message }));
      polled[`${ch}.refunds`] = await this.marketplaces.pollRefunds(ch, since, now).catch((e) => ({ error: (e as Error).message }));
    }
    this.lastPoll = now;
    return { reconcile, polled };
  }

  /**
   * With PROVIDER_MODE=mock there is no real provider to call our webhook URL, so the mock's
   * queued (signed) events are fed through the same webhook service the HTTP endpoint uses.
   */
  private async flushMockProvider() {
    if (!(this.provider instanceof MockProvider)) return 0;
    let n = 0;
    for (const body of this.provider.takeWebhooks()) {
      await this.webhooks.receive(body);
      n++;
    }
    return n;
  }
}
