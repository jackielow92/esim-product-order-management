import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../common/prisma.service';
import { parse } from '../common/validation';
import { PricingService } from '../pricing/pricing.service';
import { WebsiteOrderService } from '../orders/website-order.service';

const PlaceOrder = z.object({
  orderRef: z.string().min(1).max(60).regex(/^[A-Za-z0-9_-]+$/),
  buyer: z.object({ name: z.string().optional(), email: z.string().email() }),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1),
  payment: z.object({ pspRef: z.string().min(1), amountMyr: z.number().positive(), feeMyr: z.number().min(0).optional() }),
});
const RefundRequest = z.object({ unitIds: z.array(z.number().int().positive()).optional(), reason: z.string().max(500).optional() });

/** Called by our website's backend. */
@Controller('website')
export class WebsiteController {
  constructor(
    private readonly orders: WebsiteOrderService,
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  /** The shop: website listings with their variations and current prices. */
  @Get('listings')
  async listings(@Query('destination') destination?: string) {
    const params = await this.pricing.currentParams('WEBSITE');
    const listings = await this.prisma.listing.findMany({
      where: { channel: 'WEBSITE', status: 'ACTIVE', destinationCode: destination },
      include: { variations: { where: { active: true }, include: { providerProduct: { select: { netPriceUsd: true } } } } },
      orderBy: { id: 'asc' },
    });
    return listings.map((l) => ({
      id: l.id,
      title: l.title,
      tiers: [
        { name: l.tier1Name, options: l.tier1Options },
        { name: l.tier2Name, options: l.tier2Options },
      ],
      variations: l.variations.map((v) => ({ sku: v.sellerSku, tier1: v.tier1Value, tier2: v.tier2Value, priceMyr: this.pricing.priceOf(v, params) })),
    }));
  }

  @Post('quote')
  quote(@Body() body: unknown) {
    return this.orders.quote(parse(PlaceOrder.shape.items, (body as any)?.items));
  }

  @Post('orders')
  async place(@Body() body: unknown) {
    const { order, created } = await this.orders.place(parse(PlaceOrder, body));
    return { orderId: order.id, orderRef: order.externalOrderId, status: order.status, created };
  }

  @Get('orders/:ref')
  view(@Param('ref') ref: string) {
    return this.orders.buyerView(ref);
  }

  @Post('orders/:ref/refunds')
  refund(@Param('ref') ref: string, @Body() body: unknown) {
    return this.orders.requestRefund(ref, parse(RefundRequest, body ?? {}));
  }
}
