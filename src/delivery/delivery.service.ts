import { Inject, Injectable, Logger } from '@nestjs/common';
import { Channel, DeliveryStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { AdapterMap, EsimDeliveryPayload, MARKETPLACE_ADAPTERS } from '../channels/channel.types';
import { recomputeOrderStatus } from '../orders/order-status';

/**
 * Hands issued eSIMs to buyers.
 * Exactly-once: the ISSUED → DELIVERED transition is a conditional update that also requires
 * the unit to have no active refund; only the caller that wins it creates the delivery message,
 * whose dedupeKey ("initial:<unitId>") is unique. Duplicate webhooks or two workers therefore
 * cannot send an eSIM twice, and a refunded eSIM is never sent.
 */
@Injectable()
export class DeliveryService {
  private readonly log = new Logger(DeliveryService.name);
  /** Website e-mails are written to this outbox (a stub for an e-mail provider). */
  readonly emailOutbox: { to: string | null; subject: string; body: string }[] = [];

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: AdapterMap,
  ) {}

  async deliver(unitId: number): Promise<boolean> {
    // Claim and outbox write in one transaction: if we crash after it, the worker resends the
    // pending message; if we crash before it, the unit is still ISSUED and is picked up again.
    const orderId = await this.prisma.$transaction(async (tx) => {
      const won = await tx.esimUnit.updateMany({
        where: { id: unitId, status: 'ISSUED', refundUnits: { none: { active: true } } },
        data: { status: 'DELIVERED', deliveredAt: new Date() },
      });
      if (won.count === 0) return null;
      const unit = await tx.esimUnit.findUniqueOrThrow({
        where: { id: unitId },
        include: { orderItem: { include: { order: true, providerProduct: true } } },
      });
      const order = unit.orderItem.order;
      const payload: EsimDeliveryPayload = {
        orderExternalId: order.externalOrderId,
        buyerRef: order.buyerRef,
        recipient: order.buyerEmail,
        iccid: unit.iccid!,
        qrCode: unit.qrCode!,
        productName: unit.orderItem.providerProduct.productName,
        installUrl: unit.qrCode!, // the LPA string; a real build would link to a hosted QR page
      };
      const method = order.channel === 'WEBSITE' ? 'EMAIL' : order.channel === 'SHOPEE' ? 'SHOPEE_CHAT' : 'LAZADA_IM';
      await tx.deliveryMessage.createMany({
        data: [
          {
            unitId,
            channel: order.channel,
            method,
            dedupeKey: `initial:${unitId}`,
            recipient: order.buyerEmail ?? order.buyerRef,
            payload: payload as unknown as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      await recomputeOrderStatus(tx, order.id);
      return order.id;
    });
    if (orderId === null) return false;
    await this.send(unitId);
    return true;
  }

  /** Sends (or re-sends after a transport failure) the pending delivery message of a unit. */
  async send(unitId: number) {
    const msg = await this.prisma.deliveryMessage.findUnique({ where: { dedupeKey: `initial:${unitId}` } });
    if (!msg || msg.status === DeliveryStatus.SENT) return;
    // Re-check at send time: a refund approved after delivery was decided must stop the message.
    const blocked = await this.prisma.esimUnit.count({ where: { id: unitId, OR: [{ status: { not: 'DELIVERED' } }, { refundUnits: { some: { active: true } } }] } });
    if (blocked) {
      await this.prisma.deliveryMessage.update({ where: { id: msg.id }, data: { status: DeliveryStatus.FAILED } });
      return;
    }
    const payload = msg.payload as unknown as EsimDeliveryPayload;
    try {
      await this.transport(msg.channel, payload);
      await this.prisma.deliveryMessage.update({ where: { id: msg.id }, data: { status: DeliveryStatus.SENT, sentAt: new Date() } });
    } catch (e) {
      this.log.warn(`Delivery of unit ${unitId} failed, will retry: ${(e as Error).message}`);
      await this.prisma.deliveryMessage.update({ where: { id: msg.id }, data: { status: DeliveryStatus.PENDING } });
    }
  }

  private async transport(channel: Channel, p: EsimDeliveryPayload) {
    if (channel === 'WEBSITE') {
      this.emailOutbox.push({ to: p.recipient ?? null, subject: `Your eSIM for order ${p.orderExternalId}`, body: `${p.productName}\nICCID ${p.iccid}\n${p.qrCode}` });
      return;
    }
    const adapter = this.adapters[channel];
    if (!adapter) throw new Error(`No adapter for ${channel}`);
    await adapter.sendEsim(p);
  }

  /** Worker: deliver issued units the webhook path did not finish (crash, refund rejected). */
  async deliverPending(limit = 100) {
    const units = await this.prisma.esimUnit.findMany({
      where: { status: 'ISSUED', refundUnits: { none: { active: true } } },
      select: { id: true },
      take: limit,
    });
    let n = 0;
    for (const u of units) if (await this.deliver(u.id)) n++;
    const unsent = await this.prisma.deliveryMessage.findMany({ where: { status: DeliveryStatus.PENDING }, select: { unitId: true }, take: limit });
    for (const m of unsent) await this.send(m.unitId);
    return n;
  }
}
