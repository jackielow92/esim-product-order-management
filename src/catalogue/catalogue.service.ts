import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, ProviderProduct } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { PricingService } from '../pricing/pricing.service';
import { PROVIDER_API, ProviderApi } from '../provider/provider.types';
import {
  CatalogueProduct,
  DESTINATIONS,
  ProviderProductInfo,
  destinationName,
  normaliseProduct,
} from './catalogue';

export function toCatalogueProduct(p: ProviderProduct): CatalogueProduct {
  return {
    productCode: p.productCode,
    productName: p.productName,
    productType: p.productType,
    destinationCode: p.destinationCode,
    countryCodes: p.countryCodes,
    dataGb: p.dataGb === null ? null : Number(p.dataGb),
    isUnlimited: p.isUnlimited,
    usageDays: p.usageDays,
    validityDays: p.validityDays,
    netPriceUsd: Number(p.netPriceUsd),
    cardType: p.cardType,
    activeType: p.activeType,
  };
}

export interface ImportResult {
  created: number;
  updated: number;
  costChanged: number;
  offSale: number;
}

/**
 * Keeps ProviderProduct in step with the provider catalogue. The provider has no change feed
 * (§4.1), so a worker polls products/list; the seed imports the JSON export the same way.
 */
@Injectable()
export class CatalogueService {
  private readonly log = new Logger(CatalogueService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
  ) {}

  async syncFromProvider(): Promise<ImportResult> {
    const all: ProviderProductInfo[] = [];
    for (let page = 1; ; page++) {
      const res = await this.provider.listProducts(page, 100);
      all.push(...res.list);
      if (res.list.length < 100 || all.length >= res.total) break;
    }
    return this.importProducts(all);
  }

  async importProducts(list: ProviderProductInfo[]): Promise<ImportResult> {
    const result: ImportResult = { created: 0, updated: 0, costChanged: 0, offSale: 0 };
    const costChangedIds: number[] = [];

    const seenDestinations = new Set(list.map((p) => normaliseProduct(p).destinationCode));
    for (const code of seenDestinations) {
      const known = DESTINATIONS.find((d) => d.code === code);
      const countryCodes = known?.countryCodes ?? normaliseProduct(list.find((p) => normaliseProduct(p).destinationCode === code)!).countryCodes;
      await this.prisma.destination.upsert({
        where: { code },
        create: { code, name: destinationName(code), countryCodes },
        update: {},
      });
    }

    const existing = new Map((await this.prisma.providerProduct.findMany()).map((p) => [p.productCode, p]));
    const now = new Date();
    for (const info of list) {
      const n = normaliseProduct(info);
      const data = {
        productName: n.productName,
        productType: n.productType,
        destinationCode: n.destinationCode,
        countryCodes: n.countryCodes,
        dataGb: n.dataGb,
        isUnlimited: n.isUnlimited,
        usageDays: n.usageDays,
        validityDays: n.validityDays,
        periodType: info.periodType ?? null,
        activeType: n.activeType,
        cardType: n.cardType,
        netPriceUsd: new Prisma.Decimal(n.netPriceUsd),
        onSale: true,
        lastModifiedAt: info.lastModifiedTime ? new Date(info.lastModifiedTime) : null,
        lastSyncedAt: now,
        raw: info as unknown as Prisma.InputJsonValue,
      };
      const prev = existing.get(n.productCode);
      if (!prev) {
        await this.prisma.providerProduct.create({ data: { productCode: n.productCode, ...data } });
        result.created++;
      } else {
        await this.prisma.providerProduct.update({ where: { id: prev.id }, data });
        result.updated++;
        if (!prev.netPriceUsd.equals(data.netPriceUsd)) {
          result.costChanged++;
          costChangedIds.push(prev.id);
        }
      }
    }

    const listed = new Set(list.map((p) => p.productCode));
    const gone = [...existing.values()].filter((p) => p.onSale && !listed.has(p.productCode)).map((p) => p.id);
    if (gone.length) {
      await this.prisma.providerProduct.updateMany({ where: { id: { in: gone } }, data: { onSale: false } });
      await this.prisma.listingVariation.updateMany({ where: { providerProductId: { in: gone } }, data: { active: false } });
      result.offSale = gone.length;
      this.log.warn(`${gone.length} products no longer on sale; their variations were deactivated`);
    }
    if (costChangedIds.length) await this.pricing.repriceProducts(costChangedIds, 'COST_CHANGE');
    return result;
  }
}
