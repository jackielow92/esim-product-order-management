/**
 * Getting orders, refunds and settlements from Shopee and Lazada.
 *
 * Push first, poll as a safety net:
 *  - Push (Shopee order_status_push code 3, Lazada trade-order / reverse-order messages) gives
 *    near-real-time fulfilment. A push only says "order X changed"; we always re-read the order
 *    through the API, so a forged, stale or out-of-order push cannot inject data.
 *  - Polling (get_order_list / orders/get by update time, return and reverse lists) catches
 *    anything a push missed (our downtime, platform hiccups). Ingest is idempotent, so seeing
 *    an order through both paths is harmless.
 *  - Settlements (escrow / finance transactions) only exist after the order completes, so they
 *    are polled, never pushed.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Channel, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { AdapterMap, MARKETPLACE_ADAPTERS, MarketplaceAdapter } from '../channels/channel.types';
import { RefundService } from '../refunds/refund.service';
import { OrderIngestService } from './order-ingest.service';

@Injectable()
export class MarketplaceSyncService {
  private readonly log = new Logger(MarketplaceSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ingest: OrderIngestService,
    private readonly refunds: RefundService,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: AdapterMap,
  ) {}

  adapter(channel: Channel): MarketplaceAdapter {
    const a = this.adapters[channel];
    if (!a) throw new Error(`no adapter for ${channel}`);
    return a;
  }

  /** Re-read one order from the platform and apply it (ingest, or cancel). */
  async syncOrder(channel: Channel, externalOrderId: string) {
    const order = await this.adapter(channel).getOrder(externalOrderId);
    if (order.isCancelled) {
      const refund = await this.refunds.applyCancellation(channel, externalOrderId);
      return { action: refund ? 'cancelled' : 'ignored-cancel' };
    }
    const res = await this.ingest.ingest(order);
    return { action: res.created ? 'created' : res.skipped ? `skipped: ${res.skipped}` : 'already-known', orderId: res.order?.id };
  }

  /** Shopee push body: { shop_id, code, timestamp, data }. Code 3 = order status update. */
  async handleShopeePush(body: any) {
    if (Number(body?.code) !== 3 || !body?.data?.ordersn) return { action: 'ignored' };
    return this.syncOrder('SHOPEE', String(body.data.ordersn));
  }

  /** Lazada push body: { seller_id, message_type, data, timestamp, site }. */
  async handleLazadaPush(body: any) {
    const type = Number(body?.message_type);
    if (type === 0 && body?.data?.trade_order_id) return this.syncOrder('LAZADA', String(body.data.trade_order_id));
    if (type === 10 && body?.data?.reverse_order_id) {
      const since = new Date(Date.now() - 24 * 3600_000);
      return { action: 'reverse', ...(await this.pollRefunds('LAZADA', since)) };
    }
    return { action: 'ignored' };
  }

  async pollOrders(channel: Channel, since: Date, until = new Date()) {
    const ids = await this.adapter(channel).listOrdersUpdatedSince(since, until);
    const results = [];
    for (const id of ids) {
      try {
        results.push({ id, ...(await this.syncOrder(channel, id)) });
      } catch (e) {
        this.log.error(`${channel} order ${id}: ${(e as Error).message}`);
        results.push({ id, action: 'error' });
      }
    }
    return { checked: ids.length, results };
  }

  async pollRefunds(channel: Channel, since: Date, until = new Date()) {
    const list = await this.adapter(channel).listRefundsUpdatedSince(since, until);
    let applied = 0;
    for (const r of list) {
      try {
        const res = await this.refunds.applyMarketplaceRefund(r);
        if (res.applied) applied++;
      } catch (e) {
        this.log.error(`${channel} refund ${r.externalRefundId}: ${(e as Error).message}`);
      }
    }
    return { checked: list.length, applied };
  }

  /** Pull the channel's settlement lines for an order. Idempotent on (source, externalRef). */
  async importFinance(orderId: number) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.channel === 'WEBSITE') return { imported: 0 };
    const entries = await this.adapter(order.channel).getFinanceEntries(order.externalOrderId);
    const source = order.channel === 'SHOPEE' ? 'SHOPEE_ESCROW' : 'LAZADA_FINANCE';
    const res = await this.prisma.channelFinanceEntry.createMany({
      data: entries.map((e) => ({
        orderId,
        source,
        type: e.type,
        amountMyr: new Prisma.Decimal(e.amountMyr),
        externalRef: e.externalRef,
        occurredAt: e.occurredAt,
        raw: (e.raw ?? undefined) as Prisma.InputJsonValue | undefined,
      })),
      skipDuplicates: true,
    });
    // Shopee's escrow is one number that changes if a return happens later: keep the latest.
    for (const e of entries)
      await this.prisma.channelFinanceEntry.updateMany({ where: { source, externalRef: e.externalRef }, data: { amountMyr: new Prisma.Decimal(e.amountMyr) } });
    return { imported: res.count };
  }
}
