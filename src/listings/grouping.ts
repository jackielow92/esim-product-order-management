/**
 * Listing grouping engine. Pure and deterministic: same catalogue + same
 * limits + same prices ⇒ same listings, so it can be re-run safely and unit-tested.
 *
 * ## Model
 * Products of one destination × type form a grid:
 *   rows    = data option (1GB, 2GB, 3GB, Unlimited per day; or 1GB … 50GB in total)
 *   columns = days (1, 2, … 30)
 * A listing is a rectangle of that grid: a contiguous *band* of data options × a contiguous
 * *range* of days. Its two tiers are the band's data options and the range's days, so every
 * listing is a clean "Data × Days" choice for the buyer and every variation is one product.
 *
 * ## Search
 * 1. Try every way to cut the data options into contiguous bands (2^(n-1) ways; n ≤ 7 here).
 * 2. For each band, cut the days into contiguous ranges with an exact dynamic programme.
 *    A range either becomes a listing (it must satisfy the channel's SKU count, price ratio and
 *    our minimum size) or its products are excluded from the channel.
 * 3. Pick the cut with, in order of priority:
 *      a. fewest excluded products (sell as much of the catalogue as possible),
 *      b. fewest listings (each listing gathers more choice, reviews and sales history),
 *      c. fewest data bands (keep 1GB/2GB/3GB together for comparison where the ratio allows),
 *      d. largest smallest listing (avoid a tidy split leaving a 2-SKU leftover),
 *      e. lowest worst price ratio (headroom for admin price overrides on Shopee).
 *
 * Price ratios are measured on the channel's selling price. With the default rule
 * (cost × markup × FX) the ratio equals the cost ratio, so FX/markup changes never invalidate
 * a grouping; only per-variation overrides can, and the pricing service checks those.
 */
import {
  CatalogueProduct,
  ProductType,
  dataLabel,
  dataSortKey,
  destinationName,
  sellerSkuFor,
} from '../catalogue/catalogue';
import { Channel, ChannelLimits } from './channel-rules';

export interface PlannedVariation {
  productCode: string;
  sellerSku: string;
  tier1Value: string;
  tier2Value: string;
  priceMyr: number;
}

export interface PlannedListing {
  /** Stable natural key, e.g. "SHOPEE:CN:DAILY_PACK:1GB-3GB:4D-12D". Used for idempotent sync. */
  key: string;
  channel: Channel;
  destinationCode: string;
  productType: ProductType;
  title: string;
  tier1: { name: string; options: string[] };
  tier2: { name: string; options: string[] };
  variations: PlannedVariation[];
  minPriceMyr: number;
  maxPriceMyr: number;
  priceRatio: number;
}

export interface ExcludedProduct {
  productCode: string;
  reason: string;
}

export interface ChannelGrouping {
  channel: Channel;
  listings: PlannedListing[];
  excluded: ExcludedProduct[];
}

export type PriceFn = (product: CatalogueProduct) => number;

// ---------------------------------------------------------------------------------------------

interface Grid {
  destinationCode: string;
  productType: ProductType;
  /** Data options, ordered by allowance (Unlimited last). */
  rows: { label: string; sortKey: number }[];
  /** Day options, ascending. */
  cols: number[];
  /** cells[r][c] = product or undefined when the provider does not sell that combination. */
  cells: (CatalogueProduct | undefined)[][];
}

interface Segment {
  rowFrom: number;
  rowTo: number; // inclusive
  colFrom: number;
  colTo: number; // inclusive
}

/** Lexicographic score; lower is better. See header comment, step 3. */
interface Score {
  excluded: number;
  listings: number;
  bands: number;
  minSize: number; // larger is better (stored as is, compared reversed)
  worstRatio: number;
}

const EMPTY_SCORE: Score = {
  excluded: 0,
  listings: 0,
  bands: 0,
  minSize: Number.POSITIVE_INFINITY,
  worstRatio: 1,
};

function compareScores(a: Score, b: Score): number {
  if (a.excluded !== b.excluded) return a.excluded - b.excluded;
  if (a.listings !== b.listings) return a.listings - b.listings;
  if (a.bands !== b.bands) return a.bands - b.bands;
  if (a.minSize !== b.minSize) return b.minSize - a.minSize;
  return a.worstRatio - b.worstRatio;
}

function addScores(a: Score, b: Score): Score {
  return {
    excluded: a.excluded + b.excluded,
    listings: a.listings + b.listings,
    bands: a.bands + b.bands,
    minSize: Math.min(a.minSize, b.minSize),
    worstRatio: Math.max(a.worstRatio, b.worstRatio),
  };
}

interface Plan {
  score: Score;
  listings: Segment[];
  excluded: Segment[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function buildGrids(products: CatalogueProduct[], duplicates: ExcludedProduct[]): Grid[] {
  const byKey = new Map<string, CatalogueProduct[]>();
  for (const p of products) {
    const k = `${p.destinationCode}|${p.productType}`;
    const list = byKey.get(k) ?? [];
    list.push(p);
    byKey.set(k, list);
  }
  const grids: Grid[] = [];
  for (const [k, list] of [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [destinationCode, productType] = k.split('|') as [string, ProductType];
    const rowMap = new Map<string, number>();
    for (const p of list) rowMap.set(dataLabel(p), dataSortKey(p));
    const rows = [...rowMap.entries()]
      .map(([label, sortKey]) => ({ label, sortKey }))
      .sort((a, b) => a.sortKey - b.sortKey);
    const cols = [...new Set(list.map((p) => p.usageDays))].sort((a, b) => a - b);
    const cells: (CatalogueProduct | undefined)[][] = rows.map(() => cols.map(() => undefined));
    // Deterministic order so the "kept" duplicate is always the same one.
    const ordered = [...list].sort(
      (a, b) => a.netPriceUsd - b.netPriceUsd || a.productCode.localeCompare(b.productCode),
    );
    for (const p of ordered) {
      const r = rows.findIndex((row) => row.label === dataLabel(p));
      const c = cols.indexOf(p.usageDays);
      const existing = cells[r][c];
      if (existing) {
        // Two provider products for the same plan (e.g. two card types): a listing can only
        // show one variation per Data × Days, so keep the cheaper one.
        duplicates.push({
          productCode: p.productCode,
          reason: `Same plan as ${existing.productCode}, which is cheaper; one variation per Data × Days.`,
        });
        continue;
      }
      cells[r][c] = p;
    }
    grids.push({ destinationCode, productType, rows, cols, cells });
  }
  return grids;
}

function segmentProducts(grid: Grid, s: Segment): CatalogueProduct[] {
  const out: CatalogueProduct[] = [];
  for (let r = s.rowFrom; r <= s.rowTo; r++)
    for (let c = s.colFrom; c <= s.colTo; c++) {
      const p = grid.cells[r][c];
      if (p) out.push(p);
    }
  return out;
}

/** Best way to cut columns of one band into listings / exclusions (exact DP over suffixes). */
function planBand(
  grid: Grid,
  rowFrom: number,
  rowTo: number,
  limits: ChannelLimits,
  price: PriceFn,
): Plan {
  const n = grid.cols.length;
  const best: (Plan | undefined)[] = new Array(n + 1);
  best[n] = { score: EMPTY_SCORE, listings: [], excluded: [] };

  for (let i = n - 1; i >= 0; i--) {
    let bestHere: Plan | undefined;
    for (let j = i; j < n; j++) {
      const seg: Segment = { rowFrom, rowTo, colFrom: i, colTo: j };
      const products = segmentProducts(grid, seg);
      const rest = best[j + 1]!;
      if (products.length === 0) {
        const cand = { ...rest };
        if (!bestHere || compareScores(cand.score, bestHere.score) < 0) bestHere = cand;
        continue;
      }
      if (products.length > limits.maxSkus) break; // longer ranges only get bigger

      const prices = products.map(price);
      const ratio = Math.max(...prices) / Math.min(...prices);
      const ratioOk = limits.maxPriceRatio === null || ratio <= limits.maxPriceRatio + 1e-9;

      if (ratioOk && products.length >= limits.minSkus) {
        const cand: Plan = {
          score: addScores(rest.score, {
            excluded: 0,
            listings: 1,
            bands: 0,
            minSize: products.length,
            worstRatio: ratio,
          }),
          listings: [seg, ...rest.listings],
          excluded: rest.excluded,
        };
        if (!bestHere || compareScores(cand.score, bestHere.score) < 0) bestHere = cand;
      }
      // Excluding is always possible; the score makes it the last resort.
      const excl: Plan = {
        score: addScores(rest.score, { ...EMPTY_SCORE, excluded: products.length }),
        listings: rest.listings,
        excluded: [seg, ...rest.excluded],
      };
      if (!bestHere || compareScores(excl.score, bestHere.score) < 0) bestHere = excl;
    }
    best[i] = bestHere;
  }
  return best[0]!;
}

/** All ways to cut [0..n) into contiguous bands, as lists of [from, to] (inclusive). */
function contiguousPartitions(n: number): [number, number][][] {
  const out: [number, number][][] = [];
  for (let mask = 0; mask < 1 << (n - 1); mask++) {
    const parts: [number, number][] = [];
    let start = 0;
    for (let i = 0; i < n - 1; i++) {
      if (mask & (1 << i)) {
        parts.push([start, i]);
        start = i + 1;
      }
    }
    parts.push([start, n - 1]);
    out.push(parts);
  }
  return out;
}

function planGrid(grid: Grid, limits: ChannelLimits, price: PriceFn): Plan {
  const bandCache = new Map<string, Plan>();
  let best: Plan | undefined;
  for (const partition of contiguousPartitions(grid.rows.length)) {
    let plan: Plan = { score: EMPTY_SCORE, listings: [], excluded: [] };
    for (const [from, to] of partition) {
      const k = `${from}-${to}`;
      let band = bandCache.get(k);
      if (!band) {
        band = planBand(grid, from, to, limits, price);
        bandCache.set(k, band);
      }
      plan = {
        score: addScores(plan.score, { ...band.score, bands: band.score.listings > 0 ? 1 : 0 }),
        listings: [...plan.listings, ...band.listings],
        excluded: [...plan.excluded, ...band.excluded],
      };
    }
    if (!best || compareScores(plan.score, best.score) < 0) best = plan;
  }
  return best!;
}

// ---------------------------------------------------------------------------------------------
// Presentation: titles, tiers and keys.

function rangeLabel(values: string[], unit = ''): string {
  if (values.length === 1) return `${values[0]}${unit}`;
  return `${values[0]}–${values[values.length - 1]}${unit}`;
}

function describeData(labels: string[], productType: ProductType): string {
  if (productType === 'DAILY_PACK') {
    // At most four per-day options exist, so list them all: "1GB/2GB/3GB/Unlimited".
    return labels.join('/');
  }
  if (labels.length === 1) return labels[0];
  return rangeLabel(labels.map((l) => l.replace('GB', '')), 'GB');
}

function toListing(grid: Grid, seg: Segment, channel: Channel, price: PriceFn): PlannedListing {
  const products = segmentProducts(grid, seg);
  const dataLabels = grid.rows.slice(seg.rowFrom, seg.rowTo + 1).map((r) => r.label);
  const days = grid.cols.slice(seg.colFrom, seg.colTo + 1).filter((_, i) =>
    // Only days that exist in this band (a hole-free grid keeps all of them).
    products.some((p) => p.usageDays === grid.cols[seg.colFrom + i]),
  );
  const dayLabels = days.map((d) => `${d} ${d === 1 ? 'Day' : 'Days'}`);
  const dataOptions = dataLabels.filter((l) => products.some((p) => dataLabel(p) === l));
  const name = destinationName(grid.destinationCode);
  const daysText = `${rangeLabel(days.map(String))} ${days.length === 1 && days[0] === 1 ? 'Day' : 'Days'}`;

  const isDaily = grid.productType === 'DAILY_PACK';
  const title = isDaily
    ? dataOptions.length === 1 && dataOptions[0] === 'Unlimited'
      ? `${name} eSIM Unlimited Data Day Pass, ${daysText}`
      : `${name} eSIM Day Pass ${describeData(dataOptions, grid.productType)} per Day, ${daysText}`
    : `${name} eSIM Data Plan ${describeData(dataOptions, grid.productType)}, ${daysText}`;

  const dataTier = { name: isDaily ? 'Data per day' : 'Data', options: dataOptions };
  const daysTier = { name: 'Days', options: dayLabels };
  // Day passes: buyers pick a daily allowance, then the trip length. Data plans: trip length
  // first, then how much data. Each variation is one product.
  const [tier1, tier2] = isDaily ? [dataTier, daysTier] : [daysTier, dataTier];

  const variations: PlannedVariation[] = products
    .map((p) => {
      const data = dataLabel(p);
      const day = `${p.usageDays} ${p.usageDays === 1 ? 'Day' : 'Days'}`;
      return {
        productCode: p.productCode,
        sellerSku: sellerSkuFor(p),
        tier1Value: isDaily ? data : day,
        tier2Value: isDaily ? day : data,
        priceMyr: round2(price(p)),
      };
    })
    .sort(
      (a, b) =>
        tier1.options.indexOf(a.tier1Value) - tier1.options.indexOf(b.tier1Value) ||
        tier2.options.indexOf(a.tier2Value) - tier2.options.indexOf(b.tier2Value),
    );
  const prices = variations.map((v) => v.priceMyr);
  const minPriceMyr = Math.min(...prices);
  const maxPriceMyr = Math.max(...prices);
  const dataKey = `${dataOptions[0]}-${dataOptions[dataOptions.length - 1]}`.replace(/Unlimited/g, 'UNL');
  return {
    key: `${channel}:${grid.destinationCode}:${grid.productType}:${dataKey}:${days[0]}D-${days[days.length - 1]}D`,
    channel,
    destinationCode: grid.destinationCode,
    productType: grid.productType,
    title,
    tier1,
    tier2,
    variations,
    minPriceMyr,
    maxPriceMyr,
    priceRatio: round2(maxPriceMyr / minPriceMyr),
  };
}

function exclusionReason(grid: Grid, seg: Segment, limits: ChannelLimits, price: PriceFn): string {
  const products = segmentProducts(grid, seg);
  const prices = products.map(price);
  const ratio = Math.max(...prices) / Math.min(...prices);
  return (
    `Could only form a ${products.length}-SKU listing ` +
    `(minimum ${limits.minSkus}) within ${limits.maxSkus} SKUs` +
    (limits.maxPriceRatio ? ` and ≤ ${limits.maxPriceRatio}× price range (range would be ${ratio.toFixed(2)}×)` : '') +
    '.'
  );
}

/**
 * Group a catalogue into listings for one channel.
 * Every product ends up in exactly one listing or in `excluded`, with a reason.
 */
export function groupForChannel(
  products: CatalogueProduct[],
  channel: Channel,
  limits: ChannelLimits,
  price: PriceFn,
): ChannelGrouping {
  if (limits.maxTiers < 2) throw new Error('The grouping uses two tiers (Data and Days).');
  const excluded: ExcludedProduct[] = [];
  const listings: PlannedListing[] = [];
  for (const grid of buildGrids(products, excluded)) {
    const plan = planGrid(grid, limits, price);
    for (const seg of plan.listings) listings.push(toListing(grid, seg, channel, price));
    for (const seg of plan.excluded) {
      const reason = exclusionReason(grid, seg, limits, price);
      for (const p of segmentProducts(grid, seg)) excluded.push({ productCode: p.productCode, reason });
    }
  }
  const destOrder = ['CN', 'TH', 'SG', 'VN', 'HKMO'];
  listings.sort(
    (a, b) =>
      (destOrder.indexOf(a.destinationCode) + 1 || 99) - (destOrder.indexOf(b.destinationCode) + 1 || 99) ||
      a.destinationCode.localeCompare(b.destinationCode) ||
      a.productType.localeCompare(b.productType) ||
      a.minPriceMyr - b.minPriceMyr,
  );
  return { channel, listings, excluded };
}

/** Checks a grouping against the limits; returns human-readable violations (empty = valid). */
export function validateGrouping(grouping: ChannelGrouping, limits: ChannelLimits): string[] {
  const problems: string[] = [];
  for (const l of grouping.listings) {
    if (l.variations.length > limits.maxSkus)
      problems.push(`${l.key}: ${l.variations.length} SKUs > ${limits.maxSkus}`);
    if (l.variations.length < limits.minSkus)
      problems.push(`${l.key}: ${l.variations.length} SKUs < minimum ${limits.minSkus}`);
    if (limits.maxPriceRatio !== null && l.maxPriceMyr / l.minPriceMyr > limits.maxPriceRatio + 1e-9)
      problems.push(`${l.key}: price ratio ${(l.maxPriceMyr / l.minPriceMyr).toFixed(3)} > ${limits.maxPriceRatio}`);
    const combos = new Set(l.variations.map((v) => `${v.tier1Value}|${v.tier2Value}`));
    if (combos.size !== l.variations.length) problems.push(`${l.key}: duplicate tier combination`);
  }
  return problems;
}
