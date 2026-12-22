/**
 * Seeds a database: provider catalogue (570 products), the default pricing rule, listings for
 * all three channels, and marketplace ids (stand-in for creating the items on Shopee/Lazada).
 * Idempotent: re-running updates in place.
 */
import { readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { Channel } from '@prisma/client';
import { catalogueFile } from '../app.module';
import { CatalogueService } from '../catalogue/catalogue.service';
import { PrismaService } from '../common/prisma.service';
import { AppConfig } from '../config';
import { ListingSyncService } from '../listings/listing-sync.service';
import { PricingService } from '../pricing/pricing.service';
import { MockProvider } from '../provider/mock-provider';

export async function seedDatabase(prisma: PrismaService, config: AppConfig, log = new Logger('Seed')) {
  const catalogue = JSON.parse(readFileSync(catalogueFile(), 'utf8'));
  const pricing = new PricingService(prisma, config);
  const catalogueService = new CatalogueService(prisma, pricing, new MockProvider(config.providerWebhookSecret, catalogue.data.list));
  const listings = new ListingSyncService(prisma, pricing);

  if ((await prisma.pricingRule.count({ where: { channel: null } })) === 0)
    await prisma.pricingRule.create({
      data: { channel: null, fxUsdMyr: config.defaultFxUsdMyr, markup: config.defaultMarkup, effectiveFrom: new Date(0), createdBy: 'seed' },
    });

  const imported = await catalogueService.importProducts(catalogue.data.list);
  log.log(`Catalogue: ${imported.created} created, ${imported.updated} updated`);
  for (const channel of ['WEBSITE', 'SHOPEE', 'LAZADA'] as Channel[]) {
    const res = await listings.regenerate(channel);
    await listings.markPublishedStub(channel);
    log.log(`${channel}: ${res.listings} listings, ${res.variations} variations, ${res.excluded} excluded`);
  }
}
