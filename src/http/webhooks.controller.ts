import { Body, Controller, ForbiddenException, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ProviderWebhookService } from '../fulfilment/provider-webhook.service';
import { MarketplaceSyncService } from '../orders/marketplace-sync.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly provider: ProviderWebhookService,
    private readonly marketplaces: MarketplaceSyncService,
  ) {}

  /**
   * Provider callback (§7). The provider treats anything but exactly
   * {"code":"0000","msg":"success"} as a failure and retries; we send that for every event we
   * stored, even one for an unknown order, and an error only for a bad signature or body.
   */
  @Post('provider')
  @HttpCode(200)
  async providerEvent(@Body() body: unknown, @Res() res: Response) {
    const outcome = await this.provider.receive(body);
    if (outcome === 'invalid-signature') return res.status(401).json({ code: '2001', msg: 'invalid signature' });
    if (outcome === 'malformed') return res.status(400).json({ code: '1003', msg: 'malformed event' });
    return res.status(200).json({ code: '0000', msg: 'success' });
  }

  @Post('shopee')
  @HttpCode(200)
  async shopee(@Req() req: RawBodyRequest<Request>) {
    const raw = req.rawBody?.toString('utf8') ?? JSON.stringify(req.body);
    const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    if (!this.marketplaces.adapter('SHOPEE').verifyPush(raw, req.headers as Record<string, string>, url)) throw new ForbiddenException('bad signature');
    return this.marketplaces.handleShopeePush(req.body);
  }

  @Post('lazada')
  @HttpCode(200)
  async lazada(@Req() req: RawBodyRequest<Request>) {
    const raw = req.rawBody?.toString('utf8') ?? JSON.stringify(req.body);
    if (!this.marketplaces.adapter('LAZADA').verifyPush(raw, req.headers as Record<string, string>, '')) throw new ForbiddenException('bad signature');
    return this.marketplaces.handleLazadaPush(req.body);
  }
}
