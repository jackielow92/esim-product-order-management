import { Body, Controller, Inject, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { Channel } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AdapterMap, MARKETPLACE_ADAPTERS } from '../channels/channel.types';
import { StubTransport } from '../channels/transport';
import { AdminGuard } from '../common/admin.guard';
import { PrismaService } from '../common/prisma.service';
import { parse } from '../common/validation';
import { PricingService } from '../pricing/pricing.service';

const FakeOrder = z.object({
  orderId: z.string().regex(/^[A-Za-z0-9]{1,30}$/).optional(),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1).max(99) })).min(1).max(9),
});

/**
 * Stub mode only (CHANNEL_MODE=stub): puts a fake order "on" Shopee or Lazada, so that a signed
 * push to /webhooks/shopee or /webhooks/lazada can then fetch it like a real one. Used by
 * `make simulate-shopee-order` / `make simulate-lazada-order` (scripts/simulate.ts).
 * Prices are this channel's current selling prices. With CHANNEL_MODE=live every route is 404.
 */
@Controller('sandbox')
@UseGuards(AdminGuard)
export class SandboxController {
  private readonly shopeeOrders = new Map<string, unknown>();
  private readonly lazadaOrders = new Map<string, { order: unknown; items: unknown[] }>();
  private registered = false;

  constructor(
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: AdapterMap,
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  @Post('shopee/orders')
  async shopeeOrder(@Body() body: unknown) {
    const input = parse(FakeOrder, body);
    this.stub();
    const lines = await this.priced('SHOPEE', input.items);
    const orderSn = input.orderId ?? `SIM${Date.now().toString(36).toUpperCase()}${randomInt(100, 999)}`;
    const now = Math.floor(Date.now() / 1000);
    this.shopeeOrders.set(orderSn, {
      order_sn: orderSn,
      order_status: 'READY_TO_SHIP',
      create_time: now,
      pay_time: now,
      buyer_user_id: 4242,
      buyer_username: 'sandbox_buyer',
      item_list: lines.map((l, i) => ({
        item_id: 9000 + i,
        model_id: 8000 + i,
        model_sku: l.sku,
        model_quantity_purchased: l.quantity,
        model_discounted_price: l.priceMyr,
      })),
    });
    return { channel: 'SHOPEE', orderId: orderSn, lines };
  }

  @Post('lazada/orders')
  async lazadaOrder(@Body() body: unknown) {
    const input = parse(FakeOrder, body);
    this.stub();
    const lines = await this.priced('LAZADA', input.items);
    const orderId = input.orderId && /^\d+$/.test(input.orderId) ? input.orderId : String(Date.now());
    // Lazada reports one order item per unit (quantity 1).
    const items = lines.flatMap((l, i) =>
      Array.from({ length: l.quantity }, (_, u) => ({ order_item_id: Number(orderId) * 1000 + i * 100 + u, sku: l.sku, paid_price: l.priceMyr.toFixed(2) })),
    );
    this.lazadaOrders.set(orderId, {
      order: { order_id: Number(orderId), created_at: new Date().toISOString(), statuses: ['pending'], customer_first_name: 'Sandbox', buyer_id: 5151 },
      items,
    });
    return { channel: 'LAZADA', orderId, lines };
  }

  private stub(): StubTransport {
    const transport = (this.adapters.SHOPEE as any).transport;
    if (!(transport instanceof StubTransport)) throw new NotFoundException('sandbox routes exist only with CHANNEL_MODE=stub');
    if (!this.registered) {
      transport
        .on('/api/v2/order/get_order_detail', (_r, url) => ({
          response: { order_list: [this.shopeeOrders.get(url.searchParams.get('order_sn_list') ?? '')].filter(Boolean) },
        }))
        .on('/order/items/get', (_r, url) => ({ code: '0', data: this.lazadaOrders.get(url.searchParams.get('order_id') ?? '')?.items ?? [] }))
        .on('/order/get', (_r, url) => ({ code: '0', data: this.lazadaOrders.get(url.searchParams.get('order_id') ?? '')?.order }));
      this.registered = true;
    }
    return transport;
  }

  private async priced(channel: Channel, items: { sku: string; quantity: number }[]) {
    return Promise.all(
      items.map(async ({ sku, quantity }) => {
        const v = await this.prisma.listingVariation.findUnique({ where: { channel_sellerSku: { channel, sellerSku: sku } } });
        if (!v) throw new NotFoundException(`${sku} is not listed on ${channel}`);
        return { sku, quantity, priceMyr: await this.pricing.variationPrice(v.id) };
      }),
    );
  }
}
