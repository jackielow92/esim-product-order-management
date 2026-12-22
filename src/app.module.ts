import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig, loadConfig } from './config';
import { PrismaService } from './common/prisma.service';
import { AdminGuard } from './common/admin.guard';
import { CatalogueService } from './catalogue/catalogue.service';
import { AdapterMap, MARKETPLACE_ADAPTERS } from './channels/channel.types';
import { LazadaAdapter } from './channels/lazada.adapter';
import { ShopeeAdapter } from './channels/shopee.adapter';
import { FetchTransport, StubTransport } from './channels/transport';
import { DeliveryService } from './delivery/delivery.service';
import { ProfitService } from './finance/profit.service';
import { ReportService } from './finance/report.service';
import { FulfilmentService } from './fulfilment/fulfilment.service';
import { ProviderWebhookService } from './fulfilment/provider-webhook.service';
import { AdminController } from './http/admin.controller';
import { WebhooksController } from './http/webhooks.controller';
import { WebsiteController } from './http/website.controller';
import { ListingSyncService } from './listings/listing-sync.service';
import { MarketplaceSyncService } from './orders/marketplace-sync.service';
import { OrderIngestService } from './orders/order-ingest.service';
import { WebsiteOrderService } from './orders/website-order.service';
import { PricingService } from './pricing/pricing.service';
import { HttpProviderClient } from './provider/http-provider.client';
import { MockProvider } from './provider/mock-provider';
import { PROVIDER_API, ProviderApi } from './provider/provider.types';
import { RefundService } from './refunds/refund.service';
import { WorkerService } from './workers/worker.service';
import { SandboxController } from './http/sandbox.controller';

/** data/provider-products.json, whether running from src/ (tsx, jest) or dist/src/ (build). */
export function catalogueFile(): string {
  const candidates = [join(__dirname, '..', 'data'), join(__dirname, '..', '..', 'data'), join(process.cwd(), 'data')];
  const dir = candidates.find((d) => existsSync(join(d, 'provider-products.json')));
  if (!dir) throw new Error('data/provider-products.json not found');
  return join(dir, 'provider-products.json');
}

export function buildProvider(config: AppConfig): ProviderApi {
  if (config.providerMode === 'http')
    return new HttpProviderClient(config.providerBaseUrl, config.providerAccountId, config.providerSecret);
  const catalogue = JSON.parse(readFileSync(catalogueFile(), 'utf8'));
  return new MockProvider(config.providerWebhookSecret, catalogue.data.list);
}

export function buildAdapters(config: AppConfig): AdapterMap {
  const transport = config.channelMode === 'live' ? new FetchTransport() : new StubTransport();
  return {
    SHOPEE: new ShopeeAdapter(config.shopee, transport),
    LAZADA: new LazadaAdapter(config.lazada, transport),
  };
}

@Module({
  controllers: [WebsiteController, WebhooksController, AdminController, SandboxController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    { provide: PrismaService, useFactory: () => new PrismaService() },
    { provide: PROVIDER_API, useFactory: buildProvider, inject: [APP_CONFIG] },
    { provide: MARKETPLACE_ADAPTERS, useFactory: buildAdapters, inject: [APP_CONFIG] },
    AdminGuard,
    PricingService,
    CatalogueService,
    ListingSyncService,
    OrderIngestService,
    DeliveryService,
    FulfilmentService,
    ProviderWebhookService,
    RefundService,
    MarketplaceSyncService,
    WebsiteOrderService,
    ProfitService,
    ReportService,
    WorkerService,
  ],
})
export class AppModule {}
