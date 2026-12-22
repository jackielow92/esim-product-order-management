/**
 * Our own website: it calls our API to place an order, see its eSIMs and ask for a refund.
 * Prices are taken from our listing (never from the request), so a tampered client cannot
 * change what it pays; the request's orderRef makes the call idempotent.
 */
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { PricingService } from '../pricing/pricing.service';
import { RefundService } from '../refunds/refund.service';
import { OrderIngestService } from './order-ingest.service';

export interface WebsiteOrderInput {
  orderRef: string;
  buyer: { name?: string; email: string };
  items: { sku: string; quantity: number }[];
  /** From our payment provider, once the payment is captured. */
  payment: { pspRef: string; amountMyr: number; feeMyr?: number };
}

@Injectable()
export class WebsiteOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly ingest: OrderIngestService,
    private readonly refunds: RefundService,
  ) {}

  /** Current website price per SKU (what the shop page shows). */
  async quote(items: { sku: string; quantity: number }[]) {
    const lines = [];
    for (const it of items) {
      const v = await this.prisma.listingVariation.findUnique({
        where: { channel_sellerSku: { channel: 'WEBSITE', sellerSku: it.sku } },
        include: { providerProduct: true },
      });
      if (!v || !v.active || !v.providerProduct.onSale) throw new BadRequestException(`SKU ${it.sku} is not for sale`);
      lines.push({ sku: it.sku, quantity: it.quantity, unitPriceMyr: await this.pricing.variationPrice(v.id), name: v.providerProduct.productName });
    }
    return { lines, totalMyr: Math.round(lines.reduce((s, l) => s + l.unitPriceMyr * l.quantity, 0) * 100) / 100 };
  }

  async place(input: WebsiteOrderInput) {
    const existing = await this.prisma.order.findUnique({ where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId: input.orderRef } } });
    if (existing) return { order: existing, created: false };

    const quote = await this.quote(input.items);
    if (Math.abs(quote.totalMyr - input.payment.amountMyr) > 0.004)
      throw new BadRequestException(`Payment ${input.payment.amountMyr} does not match the order total ${quote.totalMyr}`);

    const now = new Date();
    const res = await this.ingest.ingest({
      channel: 'WEBSITE',
      externalOrderId: input.orderRef,
      channelStatus: 'PAID',
      isPaid: true,
      isCancelled: false,
      buyerName: input.buyer.name,
      buyerEmail: input.buyer.email,
      placedAt: now,
      paidAt: now,
      buyerPaidMyr: quote.totalMyr,
      lines: quote.lines.map((l, i) => ({ lineRef: String(i + 1), sellerSku: l.sku, quantity: l.quantity, unitPriceMyr: l.unitPriceMyr })),
      raw: input,
    });
    if (res.created && res.order) {
      const entries: Prisma.ChannelFinanceEntryCreateManyInput[] = [
        { orderId: res.order.id, source: 'WEBSITE_PSP', type: 'PAYMENT', amountMyr: input.payment.amountMyr, externalRef: `pay:${input.payment.pspRef}`, occurredAt: now },
      ];
      if (input.payment.feeMyr)
        entries.push({ orderId: res.order.id, source: 'WEBSITE_PSP', type: 'PSP_FEE', amountMyr: -input.payment.feeMyr, externalRef: `fee:${input.payment.pspRef}`, occurredAt: now });
      await this.prisma.channelFinanceEntry.createMany({ data: entries, skipDuplicates: true });
    }
    return { order: res.order!, created: res.created };
  }

  /** What the buyer sees: refunded or not-yet-delivered eSIMs never show a QR code. */
  async buyerView(orderRef: string) {
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId: orderRef } },
      include: { items: { include: { providerProduct: true, units: { orderBy: { unitIndex: 'asc' } } } }, refunds: true },
    });
    if (!order) throw new NotFoundException(`order ${orderRef}`);
    return {
      orderRef: order.externalOrderId,
      status: order.status,
      paidMyr: Number(order.buyerPaidMyr),
      items: order.items.map((i) => ({
        sku: i.sellerSku,
        name: i.providerProduct.productName,
        quantity: i.quantity,
        unitPriceMyr: Number(i.unitPriceMyr),
        esims: i.units.map((u) => ({
          unitId: u.id,
          state: u.status === 'DELIVERED' ? 'READY' : u.status === 'REFUNDED' || u.status === 'CANCELLED' ? 'REFUNDED' : u.status === 'FAILED' ? 'PROBLEM' : 'PREPARING',
          iccid: u.status === 'DELIVERED' ? u.iccid : null,
          qrCode: u.status === 'DELIVERED' ? u.qrCode : null,
        })),
      })),
      refunds: order.refunds.map((r) => ({ id: r.id, status: r.status, amountMyr: Number(r.buyerRefundMyr) })),
    };
  }

  async requestRefund(orderRef: string, body: { unitIds?: number[]; reason?: string }) {
    const order = await this.prisma.order.findUnique({ where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId: orderRef } } });
    if (!order) throw new NotFoundException(`order ${orderRef}`);
    const { refund } = await this.refunds.request({ orderId: order.id, source: 'WEBSITE_BUYER', unitIds: body.unitIds, reason: body.reason, by: 'buyer' });
    return refund;
  }
}
