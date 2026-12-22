/**
 * Buying eSIMs from the provider: one POST /order/create per EsimUnit, with the
 * asynchronous result arriving on the eventType 1 webhook.
 *
 * Unit:     PENDING → PURCHASING → ISSUED → DELIVERED      (or FAILED / CANCELLED / REFUNDED)
 * Attempt:  PENDING → ACCEPTED → SUCCEEDED                  (or FAILED)
 *
 * Duplicate / retry safety, layer by layer:
 *  - A unit leaves PENDING through a conditional update; only the winner creates attempt #1.
 *  - An attempt owns one idempotencyKey. Every re-send after a timeout, network error, 0429 or
 *    "still processing" reuses it, so the provider returns the same order instead of a new eSIM.
 *  - A new attempt (new key) is made only after the provider *confirms* failure (webhook code
 *    ≠ 0000, or a create rejected outright), when nothing was bought.
 *  - The webhook moves attempt and unit with conditional updates; a second copy finds nothing
 *    to move and does nothing. Delivery has its own exactly-once guard.
 */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Channel, PurchaseAttempt } from '@prisma/client';
import { APP_CONFIG, AppConfig } from '../config';
import { PrismaService } from '../common/prisma.service';
import { DeliveryService } from '../delivery/delivery.service';
import { recomputeOrderStatus } from '../orders/order-status';
import { PricingService } from '../pricing/pricing.service';
import { PROVIDER_API, ProviderApi, ProviderError, RETRYABLE_ISSUE_FAILURES } from '../provider/provider.types';

const CHANNEL_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };
/** Re-sends of one attempt (same key) before we stop and let reconciliation look it up. */
const MAX_SENDS = 12;
const HOLD_DELAY_MS = 10 * 60_000;

export interface IssuedEsim {
  orderNo: string;
  iccid: string;
  qrCode: string;
  latestActivationTime?: string;
}

@Injectable()
export class FulfilmentService {
  private readonly log = new Logger(FulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
    private readonly pricing: PricingService,
    private readonly delivery: DeliveryService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** One worker tick: start new units, then (re-)send due attempts. */
  async run() {
    const started = await this.startPending();
    const sent = await this.sendDue();
    return { started, sent };
  }

  /** Claim PENDING units and give each its first attempt (and idempotency key). */
  async startPending(limit = 100): Promise<number> {
    const units = await this.prisma.esimUnit.findMany({
      where: { status: 'PENDING' },
      include: { orderItem: { include: { order: true } } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    let started = 0;
    for (const u of units) {
      const claimed = await this.prisma.$transaction(async (tx) => {
        const won = await tx.esimUnit.updateMany({ where: { id: u.id, status: 'PENDING' }, data: { status: 'PURCHASING' } });
        if (won.count === 0) return false;
        await tx.purchaseAttempt.create({
          data: {
            unitId: u.id,
            attemptNo: 1,
            idempotencyKey: randomUUID(),
            channelOrderNo: channelOrderNo(u.orderItem.order.channel, u.orderItem.order.externalOrderId, u.orderItemId, u.unitIndex, 1),
          },
        });
        await recomputeOrderStatus(tx, u.orderItem.orderId);
        return true;
      });
      if (claimed) started++;
    }
    return started;
  }

  /** Send every attempt that is due (new, or waiting to be re-sent with its same key). */
  async sendDue(limit = 100): Promise<number> {
    const due = await this.prisma.purchaseAttempt.findMany({
      where: { status: 'PENDING', nextSendAt: { lte: new Date() }, sendCount: { lt: MAX_SENDS }, unit: { status: 'PURCHASING' } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    for (const a of due) await this.send(a);
    return due.length;
  }

  private async send(a: PurchaseAttempt) {
    const unit = await this.prisma.esimUnit.findUniqueOrThrow({
      where: { id: a.unitId },
      include: { orderItem: { include: { providerProduct: true, order: true } } },
    });
    const sendCount = a.sendCount + 1;
    await this.prisma.purchaseAttempt.update({ where: { id: a.id }, data: { sendCount } });
    try {
      const res = await this.provider.createOrder({
        productCode: unit.orderItem.providerProduct.productCode,
        channelOrderNo: a.channelOrderNo,
        idempotencyKey: a.idempotencyKey,
      });
      // PENDING → ACCEPTED only: the webhook may already have marked it SUCCEEDED (race).
      await this.prisma.purchaseAttempt.updateMany({
        where: { id: a.id, status: 'PENDING' },
        data: { status: 'ACCEPTED', providerOrderNo: res.orderNo, errorCode: null, errorMessage: null },
      });
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      const code = e.subCode ? `${e.code}/${e.subCode}` : e.code;
      if (e.kind === 'REJECTED') {
        // The provider refused the request: nothing was bought. Treat like a confirmed failure.
        await this.applyFailure(a.idempotencyKey, code, e.message);
        return;
      }
      const delay = e.kind === 'HOLD' ? HOLD_DELAY_MS : backoffMs(sendCount);
      if (e.kind === 'HOLD') this.log.error(`Provider account cannot buy (${code}): ${e.message}. Purchases on hold.`);
      await this.prisma.purchaseAttempt.updateMany({
        where: { id: a.id, status: 'PENDING' },
        data: { errorCode: code, errorMessage: e.message, nextSendAt: new Date(Date.now() + delay) },
      });
    }
  }

  /** eventType 1 with code 0000, or a reconciliation lookup that found the eSIM. */
  async applySuccess(idempotencyKey: string | undefined, channelOrderNoValue: string | undefined, esim: IssuedEsim): Promise<void> {
    const attempt = await this.findAttempt(idempotencyKey, channelOrderNoValue);
    if (!attempt) {
      this.log.warn(`Issued eSIM ${esim.iccid} matches no purchase attempt (${idempotencyKey ?? channelOrderNoValue}); recorded only in the event log`);
      return;
    }
    if (attempt.status === 'FAILED')
      this.log.error(`Attempt ${attempt.id} was failed but the provider issued ${esim.iccid}; recording it`);

    const deliverNow = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.purchaseAttempt.updateMany({
        where: { id: attempt.id, status: { not: 'SUCCEEDED' } },
        data: { status: 'SUCCEEDED', providerOrderNo: esim.orderNo },
      });
      if (moved.count === 0) return false; // duplicate event: already applied

      const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: attempt.unitId }, include: { orderItem: { include: { providerProduct: true } } } });
      if (unit.iccid && unit.iccid !== esim.iccid) {
        // A second eSIM for the same unit: should be impossible (one success per key, new keys
        // only after confirmed failure). Keep the first, flag the second for a provider refund.
        this.log.error(`Unit ${unit.id} already has ${unit.iccid}; extra eSIM ${esim.iccid} needs a provider refund`);
        await tx.esimUnit.update({ where: { id: unit.id }, data: { lastError: `extra eSIM ${esim.iccid} (${esim.orderNo}) issued` } });
        return false;
      }
      const esimData = {
        providerOrderNo: esim.orderNo,
        iccid: esim.iccid,
        qrCode: esim.qrCode,
        latestActivationTime: esim.latestActivationTime ? new Date(esim.latestActivationTime) : null,
        providerOrderStatus: unit.providerOrderStatus ?? 'NOTACTIVE',
        costUsd: unit.orderItem.providerProduct.netPriceUsd,
        fxUsdMyr: await this.pricing.bookingFx(tx),
        issuedAt: new Date(),
        lastError: null,
      };
      // Normal case: PURCHASING → ISSUED. A unit refunded while being bought stays REFUNDED,
      // but we still record the eSIM (it cost us money and must be claimed back).
      const issued = await tx.esimUnit.updateMany({
        where: { id: unit.id, status: { in: ['PURCHASING', 'FAILED'] } },
        data: { ...esimData, status: 'ISSUED' },
      });
      if (issued.count === 0) await tx.esimUnit.update({ where: { id: unit.id }, data: esimData });
      await recomputeOrderStatus(tx, unit.orderItem.orderId);
      return issued.count === 1;
    });
    if (deliverNow) await this.delivery.deliver(attempt.unitId);
  }

  /** eventType 1 with a failure code, or a create the provider rejected. Nothing was bought. */
  async applyFailure(idempotencyKey: string | undefined, code: string, message?: string, channelOrderNoValue?: string): Promise<void> {
    const attempt = await this.findAttempt(idempotencyKey, channelOrderNoValue);
    if (!attempt) {
      this.log.warn(`Failure ${code} matches no purchase attempt (${idempotencyKey})`);
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.purchaseAttempt.updateMany({
        where: { id: attempt.id, status: { in: ['PENDING', 'ACCEPTED'] } },
        data: { status: 'FAILED', errorCode: code, errorMessage: message ?? null },
      });
      if (moved.count === 0) return; // duplicate or already resolved

      const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: attempt.unitId }, include: { orderItem: { include: { order: true } } } });
      if (unit.status === 'REFUNDED') {
        // Refunded while the purchase was in flight and the purchase failed: no eSIM, no cost.
        await tx.refundUnit.updateMany({ where: { unitId: unit.id, active: true, providerCreditStatus: { in: ['TO_REQUEST', 'REQUESTED'] } }, data: { providerCreditStatus: 'NOT_APPLICABLE' } });
        return;
      }
      if (unit.status !== 'PURCHASING') return;

      const retryable = RETRYABLE_ISSUE_FAILURES.has(code) || code === '5000/4010';
      if (retryable && attempt.attemptNo < this.config.maxPurchaseAttempts) {
        const next = attempt.attemptNo + 1;
        await tx.purchaseAttempt.create({
          data: {
            unitId: unit.id,
            attemptNo: next,
            idempotencyKey: randomUUID(),
            channelOrderNo: channelOrderNo(unit.orderItem.order.channel, unit.orderItem.order.externalOrderId, unit.orderItemId, unit.unitIndex, next),
            nextSendAt: new Date(Date.now() + 60_000 * next),
          },
        });
        this.log.warn(`Unit ${unit.id}: provider failed (${code}); retrying with attempt ${next}`);
      } else {
        await tx.esimUnit.update({ where: { id: unit.id }, data: { status: 'FAILED', lastError: `${code} ${message ?? ''}`.trim() } });
        this.log.error(`Unit ${unit.id} could not be bought (${code}); order needs attention`);
      }
      await recomputeOrderStatus(tx, unit.orderItem.orderId);
    });
  }

  /** Admin: buy a FAILED unit again (e.g. after topping up or a provider outage). */
  async retryFailedUnit(unitId: number) {
    return this.prisma.$transaction(async (tx) => {
      const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: unitId }, include: { orderItem: { include: { order: true } }, attempts: true } });
      const won = await tx.esimUnit.updateMany({ where: { id: unitId, status: 'FAILED' }, data: { status: 'PURCHASING', lastError: null } });
      if (won.count === 0) return false;
      if (unit.attempts.some((a) => a.status === 'PENDING' || a.status === 'ACCEPTED')) return true; // still has a live key
      const next = Math.max(0, ...unit.attempts.map((a) => a.attemptNo)) + 1;
      await tx.purchaseAttempt.create({
        data: {
          unitId,
          attemptNo: next,
          idempotencyKey: randomUUID(),
          channelOrderNo: channelOrderNo(unit.orderItem.order.channel, unit.orderItem.order.externalOrderId, unit.orderItemId, unit.unitIndex, next),
        },
      });
      await recomputeOrderStatus(tx, unit.orderItem.orderId);
      return true;
    });
  }

  /**
   * Safety net for lost webhooks (the provider stops retrying after 2 h): look up attempts
   * that were accepted, or never acknowledged after all re-sends, by our channelOrderNo.
   */
  async reconcileStale(olderThanMs = 30 * 60_000) {
    const stale = await this.prisma.purchaseAttempt.findMany({
      where: {
        updatedAt: { lt: new Date(Date.now() - olderThanMs) },
        OR: [{ status: 'ACCEPTED' }, { status: 'PENDING', sendCount: { gte: MAX_SENDS } }],
      },
      take: 50,
    });
    let resolved = 0;
    for (const a of stale) {
      const found = await this.provider.findOrders({ channelOrderNo: a.channelOrderNo });
      const o = found.find((x) => x.qrCode && x.cardInfo?.iccid);
      if (o) {
        await this.applySuccess(a.idempotencyKey, a.channelOrderNo, {
          orderNo: o.orderNo,
          iccid: o.cardInfo!.iccid!,
          qrCode: o.qrCode!,
          latestActivationTime: o.latestActivationTime,
        });
        resolved++;
      } else if (a.status === 'PENDING') {
        // Never reached the provider: safe to try again with the same key.
        await this.prisma.purchaseAttempt.update({ where: { id: a.id }, data: { sendCount: 0, nextSendAt: new Date() } });
      } else {
        await this.prisma.purchaseAttempt.update({ where: { id: a.id }, data: { updatedAt: new Date() } });
      }
    }
    return { checked: stale.length, resolved };
  }

  /** eventType 5: keep the provider's order status, which tells refund stages apart. */
  async applyOrderStatus(items: { orderNo?: string; iccid?: string; orderStatus?: string; statusChangeTime?: string }[]) {
    for (const it of items) {
      if (!it.orderStatus) continue;
      const where = it.orderNo ? { providerOrderNo: it.orderNo } : it.iccid ? { iccid: it.iccid } : null;
      if (!where) continue;
      const activated = ['ACTIVATED', 'INUSE'].includes(it.orderStatus);
      await this.prisma.esimUnit.updateMany({
        where,
        data: { providerOrderStatus: it.orderStatus, ...(activated && it.statusChangeTime ? { activatedAt: new Date(it.statusChangeTime) } : {}) },
      });
    }
  }

  /** eventType 4: the eSIM profile's install state. */
  async applyProfileStatus(items: { iccid?: string; state?: string }[]) {
    for (const it of items) {
      if (it.iccid && it.state) await this.prisma.esimUnit.updateMany({ where: { iccid: it.iccid }, data: { profileState: it.state } });
    }
  }

  private async findAttempt(idempotencyKey?: string, channelOrderNoValue?: string) {
    if (idempotencyKey) {
      const a = await this.prisma.purchaseAttempt.findUnique({ where: { idempotencyKey } });
      if (a) return a;
    }
    if (channelOrderNoValue) return this.prisma.purchaseAttempt.findUnique({ where: { channelOrderNo: channelOrderNoValue } });
    return null;
  }
}

/** Our order number for the provider: channel, channel order, line, unit, attempt (≤ 100 chars). */
export function channelOrderNo(channel: Channel, externalOrderId: string, orderItemId: number, unitIndex: number, attemptNo: number): string {
  const safe = externalOrderId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
  return `${CHANNEL_PREFIX[channel]}-${safe}-${orderItemId}-${unitIndex}${attemptNo > 1 ? `-R${attemptNo}` : ''}`;
}

function backoffMs(sendCount: number) {
  return Math.min(5_000 * 2 ** (sendCount - 1), 15 * 60_000);
}

