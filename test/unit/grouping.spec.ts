import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CatalogueProduct } from '../../src/catalogue/catalogue';
import { CHANNELS, CHANNEL_LIMITS } from '../../src/listings/channel-rules';
import { groupForChannel, validateGrouping } from '../../src/listings/grouping';
import { loadCatalogueFile, planAllChannels } from '../../src/listings/plan-listings';
import { DEFAULT_PRICING, defaultPriceMyr } from '../../src/pricing/price-math';

const products = loadCatalogueFile(JSON.parse(readFileSync(join(__dirname, '../../data/provider-products.json'), 'utf8')));
const groupings = planAllChannels(products);
const byChannel = Object.fromEntries(groupings.map((g) => [g.channel, g]));
const price = (p: CatalogueProduct) => defaultPriceMyr(p.netPriceUsd, DEFAULT_PRICING);

describe('listing grouping on the real catalogue', () => {
  it('loads all 570 products', () => {
    expect(products).toHaveLength(570);
  });

  it.each(CHANNELS)('%s: every listing is within the platform limits', (channel) => {
    expect(validateGrouping(byChannel[channel], CHANNEL_LIMITS[channel])).toEqual([]);
  });

  it.each(CHANNELS)('%s: every product is listed exactly once or excluded with a reason', (channel) => {
    const g = byChannel[channel];
    const listed = g.listings.flatMap((l) => l.variations.map((v) => v.productCode));
    expect(new Set(listed).size).toBe(listed.length);
    const excluded = g.excluded.map((e) => e.productCode);
    expect(listed.length + excluded.length).toBe(products.length);
    expect(new Set([...listed, ...excluded])).toEqual(new Set(products.map((p) => p.productCode)));
    for (const e of g.excluded) expect(e.reason.length).toBeGreaterThan(10);
  });

  it.each(CHANNELS)('%s: a listing holds one destination and one product type, two tiers, no duplicate combination', (channel) => {
    const codes = new Map(products.map((p) => [p.productCode, p]));
    for (const l of byChannel[channel].listings) {
      const ps = l.variations.map((v) => codes.get(v.productCode)!);
      expect(new Set(ps.map((p) => p.destinationCode))).toEqual(new Set([l.destinationCode]));
      expect(new Set(ps.map((p) => p.productType))).toEqual(new Set([l.productType]));
      expect(l.tier1.options.length).toBeGreaterThan(0);
      expect(l.tier2.options.length).toBeGreaterThan(0);
      for (const v of l.variations) {
        expect(l.tier1.options).toContain(v.tier1Value);
        expect(l.tier2.options).toContain(v.tier2Value);
      }
    }
  });

  it('Shopee keeps every listing at ≤ 50 SKUs and ≤ 7× price range, without dropping products', () => {
    const g = byChannel.SHOPEE;
    expect(g.excluded).toHaveLength(0);
    expect(Math.max(...g.listings.map((l) => l.variations.length))).toBeLessThanOrEqual(50);
    expect(Math.max(...g.listings.map((l) => l.maxPriceMyr / l.minPriceMyr))).toBeLessThanOrEqual(7);
  });

  it('Shopee China data plans split into 1–5GB and 10–50GB, all durations', () => {
    const cn = byChannel.SHOPEE.listings.filter((l) => l.destinationCode === 'CN' && l.productType === 'DATA_PACK');
    expect(cn.map((l) => [l.variations.length, l.minPriceMyr, l.maxPriceMyr])).toEqual([
      [18, 7.32, 31.44],
      [24, 43.92, 230.4],
    ]);
  });

  it('Lazada needs only the 60-SKU limit: one listing per destination × type, HK&MO day passes in two', () => {
    const g = byChannel.LAZADA;
    expect(g.listings).toHaveLength(11);
    const hk = g.listings.filter((l) => l.destinationCode === 'HKMO' && l.productType === 'DAILY_PACK');
    expect(hk.map((l) => l.variations.length)).toEqual([60, 60]);
  });

  it('website: one listing per destination × type with all variations', () => {
    expect(byChannel.WEBSITE.listings).toHaveLength(10);
    expect(byChannel.WEBSITE.listings.reduce((s, l) => s + l.variations.length, 0)).toBe(570);
  });

  it('day passes use Data per day × Days, data plans Days × Data', () => {
    const daily = byChannel.SHOPEE.listings.find((l) => l.productType === 'DAILY_PACK')!;
    const plan = byChannel.SHOPEE.listings.find((l) => l.productType === 'DATA_PACK')!;
    expect([daily.tier1.name, daily.tier2.name]).toEqual(['Data per day', 'Days']);
    expect([plan.tier1.name, plan.tier2.name]).toEqual(['Days', 'Data']);
  });

  it('is deterministic', () => {
    expect(planAllChannels(products)).toEqual(groupings);
  });

  it('does not depend on FX or markup (a uniform rule keeps every ratio)', () => {
    const other = planAllChannels(products, { fxUsdMyr: 4.7, markup: 1.8 });
    const keys = (gs: typeof groupings) => gs.map((g) => g.listings.map((l) => l.key));
    expect(keys(other)).toEqual(keys(groupings));
  });
});

describe('listing grouping on synthetic grids', () => {
  const mk = (code: string, dataGb: number | null, days: number, usd: number, type: 'DAILY_PACK' | 'DATA_PACK' = 'DAILY_PACK'): CatalogueProduct => ({
    productCode: code,
    productName: code,
    productType: type,
    destinationCode: 'XX',
    countryCodes: ['XX'],
    dataGb,
    isUnlimited: dataGb === null,
    usageDays: days,
    validityDays: 60,
    netPriceUsd: usd,
    cardType: null,
    activeType: 'AUTO_ACTIVATE',
  });

  it('excludes a product that can only stand alone, and says why', () => {
    // Day 1 is cheap, day 30 is 100× more: with a 7× limit and min 2 SKUs, 30 days of 1GB can
    // pair with nothing.
    const ps = [mk('a', 1, 1, 1), mk('b', 1, 2, 1.5), mk('c', 1, 30, 100)];
    const g = groupForChannel(ps, 'SHOPEE', CHANNEL_LIMITS.SHOPEE, price);
    expect(g.listings.map((l) => l.variations.map((v) => v.productCode))).toEqual([['a', 'b']]);
    expect(g.excluded).toEqual([{ productCode: 'c', reason: expect.stringContaining('7×') }]);
  });

  it('keeps the cheaper of two products for the same plan', () => {
    const ps = [mk('dear', 1, 5, 3), mk('cheap', 1, 5, 2), mk('other', 1, 6, 2.2)];
    const g = groupForChannel(ps, 'LAZADA', CHANNEL_LIMITS.LAZADA, price);
    expect(g.listings[0].variations.map((v) => v.productCode).sort()).toEqual(['cheap', 'other']);
    expect(g.excluded).toEqual([{ productCode: 'dear', reason: expect.stringContaining('cheap') }]);
  });

  it('splits by SKU count when the price range allows more', () => {
    const ps = Array.from({ length: 4 }, (_, r) => Array.from({ length: 20 }, (_, c) => mk(`p${r}-${c}`, r + 1, c + 1, 1 + r * 0.01 + c * 0.01))).flat();
    const g = groupForChannel(ps, 'SHOPEE', CHANNEL_LIMITS.SHOPEE, price);
    expect(g.listings).toHaveLength(2); // 80 SKUs > 50 → two listings of 40
    expect(g.listings.map((l) => l.variations.length)).toEqual([40, 40]);
    expect(validateGrouping(g, CHANNEL_LIMITS.SHOPEE)).toEqual([]);
  });

  it('handles holes in the grid (a combination the provider does not sell)', () => {
    const ps = [mk('a', 1, 1, 1), mk('b', 1, 2, 1.2), mk('c', 2, 1, 1.5)]; // no 2GB × 2 days
    const g = groupForChannel(ps, 'LAZADA', CHANNEL_LIMITS.LAZADA, price);
    expect(g.listings).toHaveLength(1);
    expect(g.listings[0].variations).toHaveLength(3);
  });
});
