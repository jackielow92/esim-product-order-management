import { Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { Order, Prisma } from '@prisma/client';
import { PrismaService, isUniqueViolation } from '../common/prisma.service';
import { NormalisedOrder } from '../channels/channel.types';

export interface IngestResult {
  order: Order | null;
  created: boolean;
  skipped?: string;
}

/**
 * Stores an incoming order with one EsimUnit row per unit, in one transaction.
 *
 * Duplicate safety: (channel, externalOrderId) is unique. Whether the duplicate comes from a
 * webhook retry, push + poll, or two requests racing, the second insert fails on that key and
 * we return the existing order. Units are created only with the order, so no path can add a
 * second set of units — and only units trigger purchases.
 */
@Injectable()
export class OrderIngestService {
  private readonly log = new Logger(OrderIngestService.name);

  constructor(private readonly prisma: PrismaService) {}

  async ingest(o: NormalisedOrder): Promise<IngestResult> {
    const existing = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: o.channel, externalOrderId: o.externalOrderId } },
    });
    if (existing) {
      if (existing.channelStatus !== o.channelStatus)
        await this.prisma.order.update({ where: { id: existing.id }, data: { channelStatus: o.channelStatus } });
      return { order: existing, created: false };
    }
    // Only paid orders are fulfilled; an unpaid one is picked up again by push/poll once paid.
    if (!o.isPaid || o.isCancelled) return { order: null, created: false, skipped: `not payable (${o.channelStatus})` };
    if (o.lines.length === 0) throw new UnprocessableEntityException('order has no lines');

    const lines = [];
    for (const line of o.lines) {
      if (!Number.isInteger(line.quantity) || line.quantity < 1)
        throw new UnprocessableEntityException(`line ${line.lineRef}: quantity must be a positive integer`);
      const variation = await this.prisma.listingVariation.findUnique({
        where: { channel_sellerSku: { channel: o.channel, sellerSku: line.sellerSku } },
      });
      if (!variation) throw new UnprocessableEntityException(`Unknown ${o.channel} SKU "${line.sellerSku}" on line ${line.lineRef}`);
      lines.push({ line, variation });
    }

    try {
      const order = await this.prisma.order.create({
        data: {
          channel: o.channel,
          externalOrderId: o.externalOrderId,
          channelStatus: o.channelStatus,
          buyerName: o.buyerName,
          buyerEmail: o.buyerEmail,
          buyerRef: o.buyerRef,
          buyerPaidMyr: new Prisma.Decimal(o.buyerPaidMyr),
          placedAt: o.placedAt,
          paidAt: o.paidAt,
          raw: (o.raw ?? undefined) as Prisma.InputJsonValue | undefined,
          items: {
            create: lines.map(({ line, variation }) => ({
              lineRef: line.lineRef,
              variationId: variation.id,
              providerProductId: variation.providerProductId,
              sellerSku: line.sellerSku,
              quantity: line.quantity,
              unitPriceMyr: new Prisma.Decimal(line.unitPriceMyr),
              units: { create: Array.from({ length: line.quantity }, (_, i) => ({ unitIndex: i + 1 })) },
            })),
          },
        },
      });
      this.log.log(`Order ${o.channel}/${o.externalOrderId} stored with ${o.lines.reduce((s, l) => s + l.quantity, 0)} eSIM unit(s)`);
      return { order, created: true };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const order = await this.prisma.order.findUniqueOrThrow({
        where: { channel_externalOrderId: { channel: o.channel, externalOrderId: o.externalOrderId } },
      });
      return { order, created: false };
    }
  }
}
