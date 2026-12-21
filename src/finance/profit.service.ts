/**
 * Profit per order and the profit report. Everything in MYR.
 *
 *   profit = channel revenue − eSIM cost + provider credits
 *
 * channel revenue — what the channel actually pays us for the order:
 *   SETTLED, when we have the channel's own numbers (ChannelFinanceEntry):
 *     Shopee   payment/get_escrow_detail → order_income.escrow_amount (after commission,
 *              service and transaction fees and after return refunds)
 *     Lazada   finance/transaction/details/get → sum of every transaction on the order
 *              (item price credit, commission, payment fee, reversals)
 *     Website  our PSP: payment − PSP fee − refunds paid back
 *   ESTIMATED, until then: (buyer paid − buyer refunds) × (1 − estimated fee rate of the channel).
 *   Buyer refunds are already inside settled numbers, so they are subtracted only when estimating.
 *
 * eSIM cost — Σ over eSIMs actually bought: provider netPrice (USD, snapshot at purchase)
 *   × the FX rate booked at purchase (the pricing rule's rate, default 4.00). eSIMs never
 *   bought (cancelled or failed) cost nothing.
 * provider credits — Σ credits an admin recorded for refunded eSIMs, at the same booked rate,
 *   so a full credit cancels the cost exactly. Claims not yet decided are counted separately
 *   (pendingProviderClaims): until then the profit is provisional.
 */
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Channel, Prisma } from '@prisma/client';
import { APP_CONFIG, AppConfig } from '../config';
import { D, ZERO, allocate, money, sum } from '../common/money';
import { PrismaService } from '../common/prisma.service';

const orderInclude = {
  financeEntries: true,
  refunds: true,
  items: {
    include: {
      providerProduct: { select: { productCode: true, destinationCode: true, productType: true } },
      units: { include: { refundUnits: { where: { active: true }, include: { refund: { select: { status: true } } } } } },
    },
  },
} satisfies Prisma.OrderInclude;
type OrderForProfit = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export interface ItemProfit {
  orderItemId: number;
  sellerSku: string;
  productCode: string;
  destinationCode: string;
  productType: string;
  quantity: number;
  unitsBought: number;
  unitsRefunded: number;
  revenueMyr: number;
  costMyr: number;
  providerCreditMyr: number;
  profitMyr: number;
}

export interface OrderProfit {
  orderId: number;
  channel: Channel;
  externalOrderId: string;
  placedAt: Date;
  status: string;
  buyerPaidMyr: number;
  buyerRefundedMyr: number;
  revenue: { amountMyr: number; basis: 'SETTLED' | 'ESTIMATED'; source: string; entries: { type: string; amountMyr: number; ref: string }[] };
  esimCostUsd: number;
  esimCostMyr: number;
  providerCreditUsd: number;
  providerCreditMyr: number;
  pendingProviderClaims: number;
  profitMyr: number;
  marginPct: number | null;
  items: ItemProfit[];
}

const SOURCE_TEXT: Record<Channel, string> = {
  SHOPEE: 'Shopee escrow_amount (payment/get_escrow_detail)',
  LAZADA: 'Lazada finance transactions (finance/transaction/details/get)',
  WEBSITE: 'PSP settlement (payment − fee − refunds)',
};

@Injectable()
export class ProfitService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async forOrder(orderId: number): Promise<OrderProfit> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order) throw new NotFoundException(`order ${orderId}`);
    return this.compute(order);
  }

  async forOrders(where: Prisma.OrderWhereInput): Promise<OrderProfit[]> {
    const orders = await this.prisma.order.findMany({ where, include: orderInclude, orderBy: { placedAt: 'asc' } });
    return orders.map((o) => this.compute(o));
  }

  compute(order: OrderForProfit): OrderProfit {
    const approvedRefunds = order.refunds.filter((r) => r.status === 'APPROVED');
    const buyerRefunded = sum(approvedRefunds.map((r) => r.buyerRefundMyr));

    const settled = order.financeEntries.some((e) => e.type !== 'REFUND');
    let revenue: Prisma.Decimal;
    let source: string;
    if (settled) {
      revenue = sum(order.financeEntries.map((e) => e.amountMyr));
      source = SOURCE_TEXT[order.channel];
    } else {
      const rate = this.config.estimatedFeeRate[order.channel];
      revenue = money(D(order.buyerPaidMyr).minus(buyerRefunded).times(1 - rate));
      source = `estimate: (buyer paid − refunds) × (1 − ${rate} est. ${order.channel.toLowerCase()} fees)`;
    }

    // Per item: cost and credits from its eSIMs; revenue allocated by what the buyer kept.
    const itemRows = order.items.map((item) => {
      const bought = item.units.filter((u) => u.costUsd !== null);
      const costUsd = sum(bought.map((u) => u.costUsd!));
      const costMyr = sum(bought.map((u) => D(u.costUsd!).times(u.fxUsdMyr ?? this.config.defaultFxUsdMyr)));
      const approvedRus = item.units.flatMap((u) => u.refundUnits.filter((ru) => ru.refund.status === 'APPROVED').map((ru) => ({ ru, u })));
      const creditUsd = sum(approvedRus.map(({ ru }) => ru.providerCreditUsd ?? ZERO));
      const creditMyr = sum(approvedRus.map(({ ru, u }) => D(ru.providerCreditUsd ?? 0).times(u.fxUsdMyr ?? this.config.defaultFxUsdMyr)));
      const pending = approvedRus.filter(({ ru }) => ru.providerCreditStatus === 'TO_REQUEST' || ru.providerCreditStatus === 'REQUESTED').length;
      const refundedMyr = sum(approvedRus.map(({ ru }) => ru.buyerRefundMyr));
      const kept = D(item.unitPriceMyr).times(item.quantity).minus(refundedMyr);
      return { item, bought, costUsd, costMyr, creditUsd, creditMyr, pending, kept: kept.isNegative() ? ZERO : kept, refundedUnits: approvedRus.length };
    });
    const revenueShares = allocate(revenue, itemRows.map((r) => r.kept));

    const items: ItemProfit[] = itemRows.map((r, i) => ({
      orderItemId: r.item.id,
      sellerSku: r.item.sellerSku,
      productCode: r.item.providerProduct.productCode,
      destinationCode: r.item.providerProduct.destinationCode,
      productType: r.item.providerProduct.productType,
      quantity: r.item.quantity,
      unitsBought: r.bought.length,
      unitsRefunded: r.refundedUnits,
      revenueMyr: revenueShares[i].toNumber(),
      costMyr: money(r.costMyr).toNumber(),
      providerCreditMyr: money(r.creditMyr).toNumber(),
      profitMyr: money(revenueShares[i].minus(r.costMyr).plus(r.creditMyr)).toNumber(),
    }));

    const costMyr = money(sum(itemRows.map((r) => r.costMyr)));
    const creditMyr = money(sum(itemRows.map((r) => r.creditMyr)));
    const profit = money(revenue).minus(costMyr).plus(creditMyr);
    return {
      orderId: order.id,
      channel: order.channel,
      externalOrderId: order.externalOrderId,
      placedAt: order.placedAt,
      status: order.status,
      buyerPaidMyr: D(order.buyerPaidMyr).toNumber(),
      buyerRefundedMyr: buyerRefunded.toNumber(),
      revenue: {
        amountMyr: money(revenue).toNumber(),
        basis: settled ? 'SETTLED' : 'ESTIMATED',
        source,
        entries: order.financeEntries.map((e) => ({ type: e.type, amountMyr: D(e.amountMyr).toNumber(), ref: e.externalRef })),
      },
      esimCostUsd: sum(itemRows.map((r) => r.costUsd)).toNumber(),
      esimCostMyr: costMyr.toNumber(),
      providerCreditUsd: sum(itemRows.map((r) => r.creditUsd)).toNumber(),
      providerCreditMyr: creditMyr.toNumber(),
      pendingProviderClaims: itemRows.reduce((s, r) => s + r.pending, 0),
      profitMyr: profit.toNumber(),
      marginPct: revenue.isZero() ? null : Number(profit.dividedBy(revenue).times(100).toFixed(1)),
      items,
    };
  }
}
