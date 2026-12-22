import { BadRequestException, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Channel, JobStatus, PriceChangeSource, Prisma } from '@prisma/client';
import { APP_CONFIG, AppConfig } from '../config';
import { Db, PrismaService } from '../common/prisma.service';
import { CHANNEL_LIMITS } from '../listings/channel-rules';
import { PricingParams, effectivePriceMyr } from './price-math';

const MAX_PUSH_ATTEMPTS = 8;

type VariationWithCost = Prisma.ListingVariationGetPayload<{ include: { providerProduct: { select: { netPriceUsd: true } } } }>;

/**
 * Selling prices.
 * price = admin override ?? round2(cost USD × FX × markup), per channel.
 * Website prices are computed on read; marketplace prices must be pushed, so every change that
 * moves a marketplace price writes a PricePushJob in the same transaction (outbox pattern).
 */
@Injectable()
export class PricingService {
  private readonly log = new Logger(PricingService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The rule in force for a channel: its own latest rule, else the global one, else config. */
  async currentParams(channel: Channel, db: Db = this.prisma, at = new Date()): Promise<PricingParams> {
    const rule =
      (await db.pricingRule.findFirst({ where: { channel, effectiveFrom: { lte: at } }, orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }] })) ??
      (await db.pricingRule.findFirst({ where: { channel: null, effectiveFrom: { lte: at } }, orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }] }));
    return rule
      ? { fxUsdMyr: Number(rule.fxUsdMyr), markup: Number(rule.markup) }
      : { fxUsdMyr: this.config.defaultFxUsdMyr, markup: this.config.defaultMarkup };
  }

  /** FX used to book provider costs in MYR (the global rule's rate). */
  async bookingFx(db: Db = this.prisma): Promise<number> {
    const rule = await db.pricingRule.findFirst({ where: { channel: null, effectiveFrom: { lte: new Date() } }, orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }] });
    return rule ? Number(rule.fxUsdMyr) : this.config.defaultFxUsdMyr;
  }

  priceOf(v: VariationWithCost, params: PricingParams): number {
    return effectivePriceMyr(Number(v.providerProduct.netPriceUsd), params, v.priceOverrideMyr === null ? null : Number(v.priceOverrideMyr));
  }

  async variationPrice(variationId: number, db: Db = this.prisma): Promise<number> {
    const v = await db.listingVariation.findUniqueOrThrow({
      where: { id: variationId },
      include: { providerProduct: { select: { netPriceUsd: true } } },
    });
    return this.priceOf(v, await this.currentParams(v.channel, db));
  }

  /**
   * Admin keys in a price for one variation on one channel (null clears the override).
   * On Shopee the listing must stay within 7× after the change; `force` skips that check
   * (the listing then needs regrouping, which the response says).
   */
  async setOverride(variationId: number, priceMyr: number | null, opts: { by?: string; force?: boolean } = {}) {
    if (priceMyr !== null && !(priceMyr > 0)) throw new BadRequestException('priceMyr must be > 0 or null');
    return this.prisma.$transaction(async (tx) => {
      const v = await tx.listingVariation.findUnique({
        where: { id: variationId },
        include: { providerProduct: { select: { netPriceUsd: true } }, listing: true },
      });
      if (!v) throw new NotFoundException(`variation ${variationId}`);
      const params = await this.currentParams(v.channel, tx);
      const oldPrice = this.priceOf(v, params);
      const updated = { ...v, priceOverrideMyr: priceMyr === null ? null : new Prisma.Decimal(priceMyr) };
      const newPrice = this.priceOf(updated, params);

      const ratio = await this.listingRatio(v.listingId, params, tx, { id: v.id, price: newPrice });
      const maxRatio = CHANNEL_LIMITS[v.channel].maxPriceRatio;
      if (maxRatio !== null && ratio > maxRatio + 1e-9 && !opts.force)
        throw new UnprocessableEntityException(
          `Price ${newPrice.toFixed(2)} would make listing "${v.listing.title}" span ${ratio.toFixed(2)}× (> ${maxRatio}× on ${v.channel}). ` +
            'Choose another price, or pass force=true and regroup the listing.',
        );

      await tx.listingVariation.update({ where: { id: v.id }, data: { priceOverrideMyr: updated.priceOverrideMyr } });
      if (newPrice !== oldPrice) {
        await tx.priceChange.create({
          data: {
            variationId: v.id,
            oldPriceMyr: oldPrice,
            newPriceMyr: newPrice,
            source: priceMyr === null ? PriceChangeSource.OVERRIDE_CLEARED : PriceChangeSource.ADMIN_OVERRIDE,
            changedBy: opts.by,
          },
        });
        await this.enqueuePush(tx, v.id, v.channel, newPrice);
      }
      return { variationId: v.id, channel: v.channel, oldPriceMyr: oldPrice, newPriceMyr: newPrice, listingPriceRatio: Number(ratio.toFixed(3)), withinLimits: maxRatio === null || ratio <= maxRatio + 1e-9 };
    });
  }

  /** New default rule (global or per channel). Re-prices every variation without override. */
  async setRule(input: { channel?: Channel | null; fxUsdMyr: number; markup: number; by?: string }) {
    if (!(input.fxUsdMyr > 0) || !(input.markup > 0)) throw new BadRequestException('fxUsdMyr and markup must be > 0');
    await this.prisma.pricingRule.create({
      data: { channel: input.channel ?? null, fxUsdMyr: input.fxUsdMyr, markup: input.markup, createdBy: input.by },
    });
    const channels = input.channel ? [input.channel] : (['SHOPEE', 'LAZADA'] as Channel[]);
    let pushes = 0;
    for (const ch of channels) pushes += await this.reprice({ channel: ch, priceOverrideMyr: null }, PriceChangeSource.RULE_CHANGE);
    return { pricePushesQueued: pushes };
  }

  /** Provider cost changed for these products: re-price their marketplace variations. */
  async repriceProducts(providerProductIds: number[], source: PriceChangeSource) {
    return this.reprice({ providerProductId: { in: providerProductIds }, channel: { not: 'WEBSITE' }, priceOverrideMyr: null }, source);
  }

  private async reprice(where: Prisma.ListingVariationWhereInput, source: PriceChangeSource): Promise<number> {
    const variations = await this.prisma.listingVariation.findMany({
      where: { ...where, active: true, channel: where.channel ?? { not: 'WEBSITE' } },
      include: { providerProduct: { select: { netPriceUsd: true } } },
    });
    const paramsByChannel = new Map<Channel, PricingParams>();
    let queued = 0;
    for (const v of variations) {
      if (v.channel === 'WEBSITE') continue;
      if (!paramsByChannel.has(v.channel)) paramsByChannel.set(v.channel, await this.currentParams(v.channel));
      const price = this.priceOf(v, paramsByChannel.get(v.channel)!);
      if (v.lastPushedPriceMyr !== null && Number(v.lastPushedPriceMyr) === price) {
        // The platform already shows this price; drop any queued push of another price
        // (e.g. a rule change that was reverted before the worker sent it).
        await this.prisma.pricePushJob.updateMany({ where: { variationId: v.id, status: JobStatus.PENDING }, data: { status: JobStatus.SUPERSEDED } });
        continue;
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.priceChange.create({
          data: { variationId: v.id, oldPriceMyr: v.lastPushedPriceMyr, newPriceMyr: price, source },
        });
        await this.enqueuePush(tx, v.id, v.channel, price);
      });
      queued++;
    }
    return queued;
  }

  private async enqueuePush(tx: Prisma.TransactionClient, variationId: number, channel: Channel, priceMyr: number) {
    if (channel === 'WEBSITE') return; // our own site reads prices live
    // Only the newest price matters: older unsent pushes for the variation are superseded.
    await tx.pricePushJob.updateMany({
      where: { variationId, status: JobStatus.PENDING },
      data: { status: JobStatus.SUPERSEDED },
    });
    await tx.pricePushJob.create({ data: { variationId, channel, priceMyr } });
  }

  private async listingRatio(listingId: number, params: PricingParams, db: Db, replace?: { id: number; price: number }) {
    const vs = await db.listingVariation.findMany({
      where: { listingId, active: true },
      include: { providerProduct: { select: { netPriceUsd: true } } },
    });
    const prices = vs.map((v) => (replace && v.id === replace.id ? replace.price : this.priceOf(v, params)));
    return prices.length ? Math.max(...prices) / Math.min(...prices) : 1;
  }

  /** Worker: send due price pushes through the channel adapters. */
  async processPushJobs(
    adapters: Partial<Record<Channel, { updatePrice: (v: { externalItemId: string | null; externalSkuId: string | null; sellerSku: string; priceMyr: number }) => Promise<void> }>>,
    limit = 50,
  ) {
    const jobs = await this.prisma.pricePushJob.findMany({
      where: { status: JobStatus.PENDING, nextRunAt: { lte: new Date() } },
      include: { variation: { include: { listing: true } } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    let done = 0;
    for (const job of jobs) {
      const adapter = adapters[job.channel];
      if (!adapter) continue;
      try {
        await adapter.updatePrice({
          externalItemId: job.variation.listing.externalItemId,
          externalSkuId: job.variation.externalSkuId,
          sellerSku: job.variation.sellerSku,
          priceMyr: Number(job.priceMyr),
        });
        // Conditional: a job superseded while in flight must not overwrite a newer price.
        const res = await this.prisma.pricePushJob.updateMany({
          where: { id: job.id, status: JobStatus.PENDING },
          data: { status: JobStatus.DONE, doneAt: new Date(), attempts: { increment: 1 } },
        });
        if (res.count === 1)
          await this.prisma.listingVariation.update({ where: { id: job.variationId }, data: { lastPushedPriceMyr: job.priceMyr } });
        done++;
      } catch (e) {
        const attempts = job.attempts + 1;
        const failed = attempts >= MAX_PUSH_ATTEMPTS;
        await this.prisma.pricePushJob.update({
          where: { id: job.id },
          data: {
            attempts,
            lastError: (e as Error).message,
            status: failed ? JobStatus.FAILED : JobStatus.PENDING,
            nextRunAt: new Date(Date.now() + Math.min(2 ** attempts, 3600) * 1000),
          },
        });
        if (failed) this.log.error(`Price push ${job.id} failed permanently: ${(e as Error).message}`);
      }
    }
    return { processed: jobs.length, done };
  }
}
