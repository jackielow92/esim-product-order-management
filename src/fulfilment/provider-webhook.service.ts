import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { APP_CONFIG, AppConfig } from '../config';
import { PrismaService, isUniqueViolation } from '../common/prisma.service';
import { signingString, verifyProviderSignature } from '../provider/signature';
import { FulfilmentService } from './fulfilment.service';

export type WebhookOutcome = 'processed' | 'duplicate' | 'invalid-signature' | 'malformed' | 'failed';

/**
 * Provider → us webhooks (§7). Order of operations:
 *   1. verify the md5 signature (reject if it does not match);
 *   2. store the event, deduplicated by a hash of its signed content;
 *   3. apply it (state transitions are themselves idempotent);
 *   4. the controller always answers {"code":"0000","msg":"success"} for a stored event, even if
 *      applying failed: the event is kept and the worker re-applies it, instead of relying on
 *      the provider's retry schedule.
 */
@Injectable()
export class ProviderWebhookService {
  private readonly log = new Logger(ProviderWebhookService.name);
  /** Which array-flattening rule real events were signed with (see signature.ts). */
  signatureRuleSeen: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async receive(body: unknown): Promise<WebhookOutcome> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'malformed';
    const payload = body as Record<string, any>;
    const sig = verifyProviderSignature(payload, this.config.providerWebhookSecret);
    const dedupeKey = createHash('sha256').update(signingString(payload) + '|' + String(payload.sign ?? '')).digest('hex');

    if (!sig.valid) {
      this.log.warn('Provider webhook with invalid signature rejected');
      await this.prisma.providerWebhookEvent
        .create({ data: { dedupeKey: `invalid:${dedupeKey}`, eventType: payload.data?.eventType ?? null, signatureValid: false, payload } })
        .catch(() => undefined);
      return 'invalid-signature';
    }
    if (sig.rule !== this.signatureRuleSeen) {
      this.signatureRuleSeen = sig.rule ?? null;
      if (sig.rule !== 'index') this.log.warn(`Provider signs arrays with the "${sig.rule}" rule; update ARRAY_RULE`);
    }

    let event;
    try {
      event = await this.prisma.providerWebhookEvent.create({
        data: { dedupeKey, eventType: payload.data?.eventType ?? null, signatureValid: true, payload: payload as Prisma.InputJsonValue },
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      event = await this.prisma.providerWebhookEvent.update({ where: { dedupeKey }, data: { receiveCount: { increment: 1 } } });
      if (event.processedAt) return 'duplicate';
    }
    return this.process(event.id);
  }

  async process(eventId: number): Promise<WebhookOutcome> {
    const event = await this.prisma.providerWebhookEvent.findUniqueOrThrow({ where: { id: eventId } });
    const body = event.payload as Record<string, any>;
    try {
      await this.apply(body);
      await this.prisma.providerWebhookEvent.update({ where: { id: eventId }, data: { processedAt: new Date(), processingError: null } });
      return 'processed';
    } catch (e) {
      this.log.error(`Webhook ${eventId} failed: ${(e as Error).message}`);
      await this.prisma.providerWebhookEvent.update({ where: { id: eventId }, data: { processingError: (e as Error).message } });
      return 'failed';
    }
  }

  /** Worker: re-apply stored events whose processing failed. */
  async reprocessFailed(limit = 50) {
    const events = await this.prisma.providerWebhookEvent.findMany({
      where: { signatureValid: true, processedAt: null },
      orderBy: { id: 'asc' },
      take: limit,
    });
    for (const e of events) await this.process(e.id);
    return events.length;
  }

  private async apply(body: Record<string, any>) {
    const data = body.data ?? {};
    switch (Number(data.eventType)) {
      case 1: {
        const info = data.orderInfo ?? {};
        if (body.code === '0000' && info.iccid && info.qrCode) {
          await this.fulfilment.applySuccess(data.idempotencyKey, info.channelOrderNo, {
            orderNo: info.orderNo,
            iccid: info.iccid,
            qrCode: info.qrCode,
            latestActivationTime: info.latestActivationTime,
          });
        } else {
          await this.fulfilment.applyFailure(data.idempotencyKey, String(body.code), body.msg, info.channelOrderNo);
        }
        return;
      }
      case 4:
        await this.fulfilment.applyProfileStatus(data.data ?? []);
        return;
      case 5:
        await this.fulfilment.applyOrderStatus(data.data ?? []);
        return;
      default:
        this.log.warn(`Ignoring provider event type ${data.eventType}`);
    }
  }
}
