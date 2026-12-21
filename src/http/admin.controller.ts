import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard } from '../common/admin.guard';
import { PrismaService } from '../common/prisma.service';
import { ChannelSchema, IdParam, parse } from '../common/validation';
import { CatalogueService } from '../catalogue/catalogue.service';
import { ProfitService } from '../finance/profit.service';
import { GroupBy, ReportService } from '../finance/report.service';
import { FulfilmentService } from '../fulfilment/fulfilment.service';
import { ListingSyncService } from '../listings/listing-sync.service';
import { MarketplaceSyncService } from '../orders/marketplace-sync.service';
import { PricingService } from '../pricing/pricing.service';
import { RefundService } from '../refunds/refund.service';
import { WorkerService } from '../workers/worker.service';

const SetPrice = z.object({ priceMyr: z.number().positive().nullable(), force: z.boolean().optional(), by: z.string().optional() });
const SetRule = z.object({ channel: ChannelSchema.nullable().optional(), fxUsdMyr: z.number().positive(), markup: z.number().positive(), by: z.string().optional() });
const AdminRefund = z.object({
  unitIds: z.array(z.number().int().positive()).optional(),
  lines: z.array(z.object({ orderItemId: z.number().int().positive(), quantity: z.number().int().positive() })).optional(),
  buyerRefundMyr: z.number().min(0),
  reason: z.string().optional(),
  by: z.string().optional(),
});

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogue: CatalogueService,
    private readonly listings: ListingSyncService,
    private readonly pricing: PricingService,
    private readonly refunds: RefundService,
    private readonly fulfilment: FulfilmentService,
    private readonly profit: ProfitService,
    private readonly reports: ReportService,
    private readonly marketplaces: MarketplaceSyncService,
    private readonly workers: WorkerService,
  ) {}

  // ── catalogue & listings ──
  @Post('catalogue/sync')
  syncCatalogue() {
    return this.catalogue.syncFromProvider();
  }

  @Get('listings')
  async listListings(@Query('channel') channel?: string) {
    const ch = channel ? parse(ChannelSchema, channel) : undefined;
    const ls = await this.prisma.listing.findMany({
      where: { channel: ch, status: { not: 'INACTIVE' } },
      include: { _count: { select: { variations: { where: { active: true } } } } },
      orderBy: { id: 'asc' },
    });
    return ls.map((l) => ({ id: l.id, channel: l.channel, key: l.groupKey, title: l.title, status: l.status, externalItemId: l.externalItemId, tiers: [l.tier1Options, l.tier2Options], variations: l._count.variations }));
  }

  @Get('listings/plan/:channel')
  plan(@Param('channel') channel: string) {
    return this.listings.plan(parse(ChannelSchema, channel));
  }

  @Post('listings/regenerate/:channel')
  regenerate(@Param('channel') channel: string) {
    return this.listings.regenerate(parse(ChannelSchema, channel));
  }

  // ── pricing ──
  @Put('variations/:id/price')
  setPrice(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(SetPrice, body);
    return this.pricing.setOverride(parse(IdParam, id), b.priceMyr, { force: b.force, by: b.by });
  }

  @Put('pricing-rule')
  setRule(@Body() body: unknown) {
    return this.pricing.setRule(parse(SetRule, body));
  }

  // ── orders ──
  @Get('orders/:id')
  order(@Param('id') id: string) {
    return this.prisma.order.findUniqueOrThrow({
      where: { id: parse(IdParam, id) },
      include: { items: { include: { units: { include: { attempts: true, refundUnits: true, deliveries: true } } } }, refunds: { include: { units: true } }, financeEntries: true },
    });
  }

  @Get('orders/:id/profit')
  orderProfit(@Param('id') id: string) {
    return this.profit.forOrder(parse(IdParam, id));
  }

  @Post('orders/:id/import-finance')
  importFinance(@Param('id') id: string) {
    return this.marketplaces.importFinance(parse(IdParam, id));
  }

  @Post('units/:id/retry')
  retryUnit(@Param('id') id: string) {
    return this.fulfilment.retryFailedUnit(parse(IdParam, id));
  }

  // ── refunds ──
  @Post('orders/:id/refunds')
  async createRefund(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(AdminRefund, body);
    return (await this.refunds.request({ orderId: parse(IdParam, id), source: 'ADMIN', ...b })).refund;
  }

  @Post('refunds/:id/approve')
  approve(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ buyerRefundMyr: z.number().min(0), by: z.string().optional() }), body);
    return this.refunds.approve(parse(IdParam, id), b.buyerRefundMyr, b.by);
  }

  @Post('refunds/:id/reject')
  reject(@Param('id') id: string, @Body() body: unknown) {
    return this.refunds.reject(parse(IdParam, id), parse(z.object({ by: z.string().optional() }), body ?? {}).by);
  }

  @Post('refund-units/:id/provider-claim')
  claim(@Param('id') id: string, @Body() body: unknown) {
    return this.refunds.markProviderClaimed(parse(IdParam, id), parse(z.object({ ticketRef: z.string().min(1) }), body).ticketRef);
  }

  @Post('refund-units/:id/provider-credit')
  credit(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ amountUsd: z.number().min(0), by: z.string().optional() }), body);
    return this.refunds.recordProviderCredit(parse(IdParam, id), b.amountUsd, b.by);
  }

  @Get('refund-units/pending-provider')
  pendingProvider() {
    return this.prisma.refundUnit.findMany({
      where: { active: true, providerCreditStatus: { in: ['TO_REQUEST', 'REQUESTED'] }, refund: { status: 'APPROVED' } },
      include: { unit: { select: { iccid: true, providerOrderNo: true, costUsd: true, providerOrderStatus: true } } },
    });
  }

  // ── reports & ops ──
  @Get('reports/profit')
  report(@Query('groupBy') groupBy = 'channel', @Query('from') from?: string, @Query('to') to?: string, @Query('channel') channel?: string) {
    return this.reports.profitReport({
      groupBy: parse(z.enum(['day', 'channel', 'destination', 'product']), groupBy) as GroupBy,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      channel: channel ? parse(ChannelSchema, channel) : undefined,
    });
  }

  @Post('workers/run')
  runWorkers() {
    return this.workers.tick();
  }
}
