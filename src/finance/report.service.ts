/**
 * Profit report: revenue, cost, provider credits, profit, margin and refund rate,
 * grouped by day, channel, destination or product.
 *
 * Why this report: the business buys every eSIM before it earns anything, pays different fees
 * on each channel, and loses money on refunds after use. "Which channel and destination actually
 * makes money once fees and refunds are in?" is the question pricing has to
 * answer, and this report answers it with the same numbers as the per-order profit.
 *
 * Built on ProfitService rows (one computation, two views) and aggregated in memory: fine for
 * the volumes of a few shops; at scale the same shape becomes a SQL view or a nightly rollup.
 */
import { Injectable } from '@nestjs/common';
import { Channel } from '@prisma/client';
import { ProfitService } from './profit.service';

export type GroupBy = 'day' | 'channel' | 'destination' | 'product';

export interface ReportRow {
  key: string;
  orders: number;
  unitsSold: number;
  unitsRefunded: number;
  refundRatePct: number;
  revenueMyr: number;
  esimCostMyr: number;
  providerCreditMyr: number;
  profitMyr: number;
  marginPct: number | null;
  /** Share of revenue still estimated (not settled by the channel yet). */
  estimatedRevenuePct: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
/** Business day in Malaysia (UTC+8). */
const myDay = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);

@Injectable()
export class ReportService {
  constructor(private readonly profit: ProfitService) {}

  async profitReport(opts: { groupBy: GroupBy; from?: Date; to?: Date; channel?: Channel }) {
    const orders = await this.profit.forOrders({
      placedAt: { gte: opts.from, lt: opts.to },
      channel: opts.channel,
    });
    const acc = new Map<string, ReportRow & { orderIds: Set<number>; estimated: number }>();
    for (const o of orders) {
      for (const it of o.items) {
        const key =
          opts.groupBy === 'day' ? myDay(o.placedAt)
          : opts.groupBy === 'channel' ? o.channel
          : opts.groupBy === 'destination' ? it.destinationCode
          : it.sellerSku;
        const row =
          acc.get(key) ??
          { key, orders: 0, unitsSold: 0, unitsRefunded: 0, refundRatePct: 0, revenueMyr: 0, esimCostMyr: 0, providerCreditMyr: 0, profitMyr: 0, marginPct: null, estimatedRevenuePct: 0, orderIds: new Set<number>(), estimated: 0 };
        row.orderIds.add(o.orderId);
        row.unitsSold += it.quantity;
        row.unitsRefunded += it.unitsRefunded;
        row.revenueMyr += it.revenueMyr;
        row.esimCostMyr += it.costMyr;
        row.providerCreditMyr += it.providerCreditMyr;
        row.profitMyr += it.profitMyr;
        if (o.revenue.basis === 'ESTIMATED') row.estimated += it.revenueMyr;
        acc.set(key, row);
      }
    }
    const rows: ReportRow[] = [...acc.values()]
      .map(({ orderIds, estimated, ...row }) => ({
        ...row,
        orders: orderIds.size,
        revenueMyr: r2(row.revenueMyr),
        esimCostMyr: r2(row.esimCostMyr),
        providerCreditMyr: r2(row.providerCreditMyr),
        profitMyr: r2(row.profitMyr),
        refundRatePct: row.unitsSold ? r2((row.unitsRefunded / row.unitsSold) * 100) : 0,
        marginPct: row.revenueMyr ? r2((row.profitMyr / row.revenueMyr) * 100) : null,
        estimatedRevenuePct: row.revenueMyr ? r2((estimated / row.revenueMyr) * 100) : 0,
      }))
      .sort((a, b) => (opts.groupBy === 'day' ? a.key.localeCompare(b.key) : b.profitMyr - a.profitMyr));
    const total = rows.reduce(
      (t, r) => ({
        orders: t.orders + r.orders,
        unitsSold: t.unitsSold + r.unitsSold,
        unitsRefunded: t.unitsRefunded + r.unitsRefunded,
        revenueMyr: r2(t.revenueMyr + r.revenueMyr),
        esimCostMyr: r2(t.esimCostMyr + r.esimCostMyr),
        providerCreditMyr: r2(t.providerCreditMyr + r.providerCreditMyr),
        profitMyr: r2(t.profitMyr + r.profitMyr),
      }),
      { orders: 0, unitsSold: 0, unitsRefunded: 0, revenueMyr: 0, esimCostMyr: 0, providerCreditMyr: 0, profitMyr: 0 },
    );
    // Orders spanning several groups count once per group; the total counts each order once.
    total.orders = orders.length;
    return { groupBy: opts.groupBy, currency: 'MYR', rows, total };
  }
}
