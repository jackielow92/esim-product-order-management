/**
 * Refunds.
 *
 * A refund is about specific eSIMs (RefundUnit), so partial refunds are natural: refund 1 of 3
 * and the other 2 stay delivered. Two amounts are kept apart on purpose:
 *   - buyerRefundMyr (Refund + per-unit allocation): what the buyer got back, decided by the
 *     platform (Shopee/Lazada) or by our admin (website);
 *   - providerCreditUsd (RefundUnit): what the provider credited back to our balance, entered
 *     by an admin after a manual claim (the provider has no refund API). It may be 0.
 *
 * Effect on the eSIM: once a unit is in an active refund it is never delivered (delivery
 * requires "no active refund"), and once approved it is CANCELLED (never bought) or REFUNDED
 * (bought), which hides its QR code everywhere.
 */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Channel, EsimUnit, Prisma, RefundSource, RefundStatus, UsageStage } from '@prisma/client';
import { D, ZERO, allocate, sum } from '../common/money';
import { PrismaService, isUniqueViolation } from '../common/prisma.service';
import { NormalisedRefund } from '../channels/channel.types';
import { DeliveryService } from '../delivery/delivery.service';
import { recomputeOrderStatus } from '../orders/order-status';

export interface RefundRequest {
  orderId: number;
  source: RefundSource;
  externalRefundId?: string;
  /** Exact eSIMs (website buyer, admin). */
  unitIds?: number[];
  /** Or a quantity per order line / seller SKU (marketplace returns). */
  lines?: { orderItemId?: number; sellerSku?: string; quantity: number }[];
  /** Required except for website requests (which default to the price paid). */
  buyerRefundMyr?: number;
  reason?: string;
  by?: string;
}

const CHANNEL_OF_SOURCE: Record<RefundSource, Channel | null> = {
  WEBSITE_BUYER: 'WEBSITE',
  SHOPEE_CANCELLATION: 'SHOPEE',
  SHOPEE_RETURN: 'SHOPEE',
  LAZADA_CANCELLATION: 'LAZADA',
  LAZADA_REVERSE: 'LAZADA',
  ADMIN: null,
};

const STAGE_RANK: Record<UsageStage, number> = { NOT_PURCHASED: 0, NOT_ACTIVATED: 1, IN_USE: 2, ENDED: 3 };

/** How far an eSIM got, which decides what the provider may credit back. */
export function usageStageOf(u: Pick<EsimUnit, 'status' | 'providerOrderStatus'>): UsageStage {
  if (u.status === 'PENDING' || u.status === 'FAILED' || u.status === 'CANCELLED') return 'NOT_PURCHASED';
  switch (u.providerOrderStatus) {
    case 'ACTIVATED':
    case 'INUSE':
      return 'IN_USE';
    case 'USED':
    case 'EXPIRED':
    case 'TERMINATION':
      return 'ENDED';
    default:
      return 'NOT_ACTIVATED';
  }
}

@Injectable()
export class RefundService {
  private readonly log = new Logger(RefundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: DeliveryService,
  ) {}

  async request(req: RefundRequest) {
    const order = await this.prisma.order.findUnique({
      where: { id: req.orderId },
      include: { items: { include: { units: { include: { refundUnits: { where: { active: true } } } } } } },
    });
    if (!order) throw new NotFoundException(`order ${req.orderId}`);
    const channel = CHANNEL_OF_SOURCE[req.source] ?? order.channel;
    if (channel !== order.channel) throw new BadRequestException(`${req.source} refund on a ${order.channel} order`);

    if (req.externalRefundId) {
      const existing = await this.prisma.refund.findUnique({
        where: { channel_externalRefundId: { channel, externalRefundId: req.externalRefundId } },
        include: { units: true },
      });
      if (existing) return { refund: existing, created: false };
    }

    const units = this.selectUnits(order.items, req);
    const priceOfUnit = new Map(order.items.flatMap((i) => i.units.map((u) => [u.id, i.unitPriceMyr] as const)));
    const stages = units.map((u) => usageStageOf(u));
    const paidForUnits = sum(units.map((u) => priceOfUnit.get(u.id)!));

    // Website buyers: unused eSIMs are refunded in full automatically; after use, a human decides.
    let status: RefundStatus = RefundStatus.APPROVED;
    let amount: Prisma.Decimal;
    if (req.source === 'WEBSITE_BUYER') {
      const unused = stages.every((s) => s === 'NOT_PURCHASED' || s === 'NOT_ACTIVATED');
      status = unused ? RefundStatus.APPROVED : RefundStatus.PENDING_REVIEW;
      amount = unused ? paidForUnits : D(req.buyerRefundMyr ?? 0);
    } else {
      if (req.buyerRefundMyr === undefined) throw new BadRequestException('buyerRefundMyr is required');
      amount = D(req.buyerRefundMyr);
    }
    if (amount.isNegative()) throw new BadRequestException('buyerRefundMyr must be ≥ 0');
    if (amount.greaterThan(paidForUnits.plus(0.005)))
      this.log.warn(`Refund ${amount} exceeds ${paidForUnits} paid for the selected eSIMs (order ${order.id})`);

    const shares = allocate(amount, units.map((u) => priceOfUnit.get(u.id)!));
    try {
      const refund = await this.prisma.$transaction(async (tx) => {
        const refund = await tx.refund.create({
          data: {
            orderId: order.id,
            channel,
            source: req.source,
            externalRefundId: req.externalRefundId,
            status,
            buyerRefundMyr: amount,
            reason: req.reason,
            decidedBy: status === 'APPROVED' ? (req.by ?? 'auto') : null,
            decidedAt: status === 'APPROVED' ? new Date() : null,
            units: {
              create: units.map((u, i) => ({
                unitId: u.id,
                usageStage: stages[i],
                buyerRefundMyr: shares[i],
                providerCreditStatus: stages[i] === 'NOT_PURCHASED' ? 'NOT_APPLICABLE' : 'TO_REQUEST',
              })),
            },
          },
          include: { units: true },
        });
        if (status === 'APPROVED') await this.applyApproved(tx, refund.id);
        await recomputeOrderStatus(tx, order.id);
        return tx.refund.findUniqueOrThrow({ where: { id: refund.id }, include: { units: true } });
      });
      return { refund, created: true };
    } catch (e) {
      // Unique (channel, externalRefundId): the same callback raced us. Or a unit is already in
      // another active refund (partial unique index on RefundUnit).
      if (isUniqueViolation(e) && req.externalRefundId) {
        const refund = await this.prisma.refund.findUniqueOrThrow({
          where: { channel_externalRefundId: { channel, externalRefundId: req.externalRefundId } },
          include: { units: true },
        });
        return { refund, created: false };
      }
      if (isUniqueViolation(e) || (e instanceof Prisma.PrismaClientKnownRequestError && e.message.includes('RefundUnit_unitId_active_key')))
        throw new ConflictException('One of the eSIMs is already being refunded');
      throw e;
    }
  }

  /** Admin decision on a website refund after use. */
  async approve(refundId: number, buyerRefundMyr: number, by?: string) {
    if (!(buyerRefundMyr >= 0)) throw new BadRequestException('buyerRefundMyr must be ≥ 0');
    return this.prisma.$transaction(async (tx) => {
      const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: { include: { unit: { include: { orderItem: true } } } } } });
      const won = await tx.refund.updateMany({
        where: { id: refundId, status: 'PENDING_REVIEW' },
        data: { status: 'APPROVED', buyerRefundMyr, decidedBy: by, decidedAt: new Date() },
      });
      if (won.count === 0) throw new ConflictException(`refund ${refundId} is ${refund.status}, not PENDING_REVIEW`);
      const shares = allocate(buyerRefundMyr, refund.units.map((ru) => ru.unit.orderItem.unitPriceMyr));
      for (const [i, ru] of refund.units.entries())
        await tx.refundUnit.update({ where: { id: ru.id }, data: { buyerRefundMyr: shares[i] } });
      await this.applyApproved(tx, refundId);
      await recomputeOrderStatus(tx, refund.orderId);
      return tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
    });
  }

  /** Admin turns down a website refund: the eSIMs are released (and delivered if waiting). */
  async reject(refundId: number, by?: string) {
    const refund = await this.prisma.$transaction(async (tx) => {
      const won = await tx.refund.updateMany({
        where: { id: refundId, status: 'PENDING_REVIEW' },
        data: { status: 'REJECTED', buyerRefundMyr: 0, decidedBy: by, decidedAt: new Date() },
      });
      if (won.count === 0) throw new ConflictException(`refund ${refundId} is not PENDING_REVIEW`);
      await tx.refundUnit.updateMany({ where: { refundId }, data: { active: false, buyerRefundMyr: 0 } });
      return tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
    });
    for (const ru of refund.units) await this.delivery.deliver(ru.unitId);
    return refund;
  }

  async markProviderClaimed(refundUnitId: number, ticketRef: string) {
    const res = await this.prisma.refundUnit.updateMany({
      where: { id: refundUnitId, active: true, providerCreditStatus: 'TO_REQUEST', refund: { status: 'APPROVED' } },
      data: { providerCreditStatus: 'REQUESTED', providerTicketRef: ticketRef },
    });
    if (res.count === 0) throw new ConflictException(`refund unit ${refundUnitId} is not waiting for a provider claim`);
    return this.prisma.refundUnit.findUniqueOrThrow({ where: { id: refundUnitId } });
  }

  /** What the provider credited back for this eSIM (USD, may be 0, at most what it cost). */
  async recordProviderCredit(refundUnitId: number, amountUsd: number, by?: string) {
    if (!(amountUsd >= 0)) throw new BadRequestException('amountUsd must be ≥ 0');
    const ru = await this.prisma.refundUnit.findUnique({ where: { id: refundUnitId }, include: { unit: true, refund: true } });
    if (!ru || !ru.active) throw new NotFoundException(`active refund unit ${refundUnitId}`);
    if (ru.refund.status !== 'APPROVED') throw new ConflictException('refund is not approved');
    if (ru.providerCreditStatus === 'NOT_APPLICABLE') throw new ConflictException('this eSIM was never bought; there is nothing to credit');
    if (ru.unit.costUsd && D(amountUsd).greaterThan(ru.unit.costUsd))
      throw new BadRequestException(`credit ${amountUsd} exceeds the eSIM's cost ${ru.unit.costUsd} USD`);
    return this.prisma.refundUnit.update({
      where: { id: refundUnitId },
      data: { providerCreditStatus: 'RECORDED', providerCreditUsd: amountUsd, providerCreditAt: new Date(), providerCreditBy: by },
    });
  }

  /**
   * A marketplace reports a cancellation or return (push or poll). Idempotent on the
   * platform's refund id. Only completed refunds are applied: while Shopee/Lazada are still
   * deciding, the buyer has not been refunded and the eSIM stays theirs.
   */
  async applyMarketplaceRefund(r: NormalisedRefund) {
    if (!r.isCompleted) return { applied: false, reason: 'not completed on the platform yet' };
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: r.channel, externalOrderId: r.externalOrderId } },
      include: { items: true },
    });
    if (!order) return { applied: false, reason: `order ${r.externalOrderId} unknown` };
    const source: RefundSource =
      r.channel === 'SHOPEE'
        ? r.kind === 'CANCELLATION' ? 'SHOPEE_CANCELLATION' : 'SHOPEE_RETURN'
        : r.kind === 'CANCELLATION' ? 'LAZADA_CANCELLATION' : 'LAZADA_REVERSE';
    const lines = this.linesForMarketplace(order.items, r.lines);
    const { refund, created } = await this.request({
      orderId: order.id,
      source,
      externalRefundId: r.externalRefundId,
      lines: lines.length ? lines : undefined,
      buyerRefundMyr: r.buyerRefundMyr,
      reason: r.reason,
      by: r.channel.toLowerCase(),
    });
    return { applied: created, refundId: refund.id };
  }

  /** A cancelled marketplace order: refund every eSIM not yet refunded. */
  async applyCancellation(channel: Channel, externalOrderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel, externalOrderId } },
      include: { refunds: { where: { status: { not: 'REJECTED' } } } },
    });
    if (!order) return null;
    const refunded = sum(order.refunds.map((r) => r.buyerRefundMyr));
    const live = await this.prisma.esimUnit.count({
      where: { orderItem: { orderId: order.id }, status: { notIn: ['CANCELLED', 'REFUNDED'] }, refundUnits: { none: { active: true } } },
    });
    if (live === 0) return null;
    return this.request({
      orderId: order.id,
      source: channel === 'SHOPEE' ? 'SHOPEE_CANCELLATION' : channel === 'LAZADA' ? 'LAZADA_CANCELLATION' : 'ADMIN',
      externalRefundId: `cancel:${externalOrderId}`,
      buyerRefundMyr: Math.max(0, D(order.buyerPaidMyr).minus(refunded).toNumber()),
      reason: 'Order cancelled on the platform',
      by: channel.toLowerCase(),
    });
  }

  // ---------------------------------------------------------------------------------------------

  private async applyApproved(tx: Prisma.TransactionClient, refundId: number) {
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
    for (const ru of refund.units) {
      // Not bought yet: cancel it so fulfilment never buys it. Conditional, because fulfilment
      // may be claiming the same unit right now; if it won, the unit is being bought → REFUNDED.
      const cancelled = await tx.esimUnit.updateMany({ where: { id: ru.unitId, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'CANCELLED' } });
      if (cancelled.count === 1) {
        await tx.refundUnit.update({ where: { id: ru.id }, data: { providerCreditStatus: 'NOT_APPLICABLE' } });
        continue;
      }
      await tx.esimUnit.updateMany({
        where: { id: ru.unitId, status: { in: ['PURCHASING', 'ISSUED', 'DELIVERED'] } },
        data: { status: 'REFUNDED' },
      });
      if (ru.providerCreditStatus === 'NOT_APPLICABLE')
        await tx.refundUnit.update({ where: { id: ru.id }, data: { providerCreditStatus: 'TO_REQUEST' } });
    }
    // On our own site we pay the buyer back through the PSP: that is a real money movement.
    if (refund.channel === 'WEBSITE' && refund.buyerRefundMyr.greaterThan(ZERO))
      await tx.channelFinanceEntry.createMany({
        data: [
          {
            orderId: refund.orderId,
            source: 'WEBSITE_PSP',
            type: 'REFUND',
            amountMyr: refund.buyerRefundMyr.negated(),
            externalRef: `refund:${refund.id}`,
            occurredAt: new Date(),
          },
        ],
        skipDuplicates: true,
      });
  }

  private selectUnits(
    items: (Prisma.OrderItemGetPayload<{}> & { units: (EsimUnit & { refundUnits: unknown[] })[] })[],
    req: RefundRequest,
  ): EsimUnit[] {
    const refundable = (u: EsimUnit & { refundUnits: unknown[] }) => u.refundUnits.length === 0 && u.status !== 'CANCELLED' && u.status !== 'REFUNDED';
    const all = items.flatMap((i) => i.units);
    if (req.unitIds?.length) {
      const chosen = req.unitIds.map((id) => all.find((u) => u.id === id));
      if (chosen.some((u) => !u)) throw new BadRequestException('unit not in this order');
      if (chosen.some((u) => !refundable(u!))) throw new ConflictException('an eSIM is already refunded or being refunded');
      return chosen as EsimUnit[];
    }
    if (req.lines?.length) {
      const out: EsimUnit[] = [];
      for (const line of req.lines) {
        const item = items.find((i) => (line.orderItemId ? i.id === line.orderItemId : i.sellerSku === line.sellerSku));
        if (!item) throw new BadRequestException(`no order line for ${line.orderItemId ?? line.sellerSku}`);
        // Without the exact eSIM, refund the least used ones first (most likely the unused one).
        const candidates = item.units
          .filter((u) => refundable(u) && !out.includes(u))
          .sort((a, b) => STAGE_RANK[usageStageOf(a)] - STAGE_RANK[usageStageOf(b)] || b.unitIndex - a.unitIndex);
        if (candidates.length < line.quantity) throw new ConflictException(`only ${candidates.length} refundable eSIM(s) left on ${item.sellerSku}`);
        out.push(...candidates.slice(0, line.quantity));
      }
      return out;
    }
    const live = all.filter(refundable);
    if (!live.length) throw new ConflictException('nothing left to refund on this order');
    return live;
  }

  private linesForMarketplace(items: { id: number; sellerSku: string; lineRef: string }[], lines: NormalisedRefund['lines']) {
    const out: { orderItemId: number; quantity: number }[] = [];
    for (const l of lines) {
      // The platform's line id names the exact line (Lazada: the exact eSIM); the SKU is only a
      // fallback, as several lines can share one.
      const item = (l.lineRef && items.find((i) => i.lineRef === l.lineRef)) || items.find((i) => i.sellerSku === l.sellerSku);
      if (!item) throw new BadRequestException(`refund line ${l.sellerSku} matches no order line`);
      const existing = out.find((o) => o.orderItemId === item.id);
      if (existing) existing.quantity += l.quantity;
      else out.push({ orderItemId: item.id, quantity: l.quantity });
    }
    return out;
  }
}
