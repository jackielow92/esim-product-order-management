import { Injectable } from '@nestjs/common';
import { Channel, ListingStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { toCatalogueProduct } from '../catalogue/catalogue.service';
import { PricingService } from '../pricing/pricing.service';
import { defaultPriceMyr } from '../pricing/price-math';
import { CHANNEL_LIMITS } from './channel-rules';
import { ChannelGrouping, groupForChannel, validateGrouping } from './grouping';

/**
 * Turns the grouping plan into Listing / ListingVariation rows. Idempotent: listings are keyed
 * by groupKey and variations by (channel, product), so re-running after a catalogue change
 * moves variations, keeps their price overrides and marketplace ids, and retires what is gone.
 */
@Injectable()
export class ListingSyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  async plan(channel: Channel): Promise<ChannelGrouping> {
    const products = (await this.prisma.providerProduct.findMany({ where: { onSale: true } })).map(toCatalogueProduct);
    const params = await this.pricing.currentParams(channel);
    const grouping = groupForChannel(products, channel, CHANNEL_LIMITS[channel], (p) => defaultPriceMyr(p.netPriceUsd, params));
    const problems = validateGrouping(grouping, CHANNEL_LIMITS[channel]);
    if (problems.length) throw new Error(`Grouping for ${channel} violates limits: ${problems.join('; ')}`);
    return grouping;
  }

  async regenerate(channel: Channel) {
    const grouping = await this.plan(channel);
    const products = new Map(
      (await this.prisma.providerProduct.findMany({ select: { id: true, productCode: true } })).map((p) => [p.productCode, p.id]),
    );

    await this.prisma.$transaction(
      async (tx) => {
        const keptListingIds: number[] = [];
        const keptVariationProductIds: number[] = [];
        for (const l of grouping.listings) {
          const data = {
            destinationCode: l.destinationCode,
            productType: l.productType,
            title: l.title,
            tier1Name: l.tier1.name,
            tier1Options: l.tier1.options,
            tier2Name: l.tier2.name,
            tier2Options: l.tier2.options,
          };
          const listing = await tx.listing.upsert({
            where: { channel_groupKey: { channel, groupKey: l.key } },
            create: { channel, groupKey: l.key, ...data, status: channel === 'WEBSITE' ? ListingStatus.ACTIVE : ListingStatus.DRAFT },
            update: data,
          });
          keptListingIds.push(listing.id);
          for (const v of l.variations) {
            const providerProductId = products.get(v.productCode)!;
            keptVariationProductIds.push(providerProductId);
            await tx.listingVariation.upsert({
              where: { channel_providerProductId: { channel, providerProductId } },
              create: {
                listingId: listing.id,
                channel,
                providerProductId,
                tier1Value: v.tier1Value,
                tier2Value: v.tier2Value,
                sellerSku: v.sellerSku,
              },
              update: { listingId: listing.id, tier1Value: v.tier1Value, tier2Value: v.tier2Value, sellerSku: v.sellerSku, active: true },
            });
          }
        }
        await tx.listingVariation.updateMany({
          where: { channel, providerProductId: { notIn: keptVariationProductIds } },
          data: { active: false },
        });
        await tx.listing.updateMany({ where: { channel, id: { notIn: keptListingIds } }, data: { status: ListingStatus.INACTIVE } });
        await tx.listingExclusion.deleteMany({ where: { channel } });
        if (grouping.excluded.length)
          await tx.listingExclusion.createMany({
            data: grouping.excluded.map((e) => ({ channel, providerProductId: products.get(e.productCode)!, reason: e.reason })),
          });
      },
      { timeout: 60_000 },
    );
    return {
      channel,
      listings: grouping.listings.length,
      variations: grouping.listings.reduce((s, l) => s + l.variations.length, 0),
      excluded: grouping.excluded.length,
    };
  }

  /**
   * Creating items on Shopee (add_item + init_tier_variation) / Lazada (CreateProduct) is out of
   * scope; this stands in for it by assigning the ids the platform would return, so the price
   * push and order mapping have something to work with.
   */
  async markPublishedStub(channel: Channel) {
    if (channel === 'WEBSITE') return;
    const prefix = channel === 'SHOPEE' ? 2_000_000_000 : 3_000_000_000;
    const params = await this.pricing.currentParams(channel);
    const listings = await this.prisma.listing.findMany({
      where: { channel, status: ListingStatus.DRAFT },
      include: { variations: { include: { providerProduct: { select: { netPriceUsd: true } } } } },
    });
    for (const l of listings) {
      await this.prisma.$transaction([
        this.prisma.listing.update({
          where: { id: l.id },
          data: { status: ListingStatus.ACTIVE, externalItemId: l.externalItemId ?? String(prefix + l.id) },
        }),
        ...l.variations.map((v) =>
          this.prisma.listingVariation.update({
            where: { id: v.id },
            data: {
              externalSkuId: v.externalSkuId ?? String(prefix + 500_000_000 + v.id),
              lastPushedPriceMyr: new Prisma.Decimal(this.pricing.priceOf(v, params)),
            },
          }),
        ),
      ]);
    }
  }
}
