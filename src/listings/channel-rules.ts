export type Channel = 'WEBSITE' | 'SHOPEE' | 'LAZADA';
export const CHANNELS: Channel[] = ['WEBSITE', 'SHOPEE', 'LAZADA'];

/** What one listing on a channel may contain. */
export interface ChannelLimits {
  /** Variation types (tiers) per listing. Every listing here uses exactly 2: Data and Days. */
  maxTiers: number;
  /** Variations (SKUs) per listing. */
  maxSkus: number;
  /** Highest price ÷ lowest price inside one listing; null = no limit. */
  maxPriceRatio: number | null;
  /**
   * Our own rule, not the platform's: a listing smaller than this is not worth creating
   * (a one-SKU "listing" has no real variations). Products that could only end up in such a
   * listing are left off the channel and reported as excluded.
   */
  minSkus: number;
}

export const CHANNEL_LIMITS: Record<Channel, ChannelLimits> = {
  // Shopee MY: 2 tiers, 50 models, price range ≤ 7×.
  SHOPEE: { maxTiers: 2, maxSkus: 50, maxPriceRatio: 7, minSkus: 2 },
  // Lazada MY: 2 variation attributes, 60 SKUs, no price-range rule.
  LAZADA: { maxTiers: 2, maxSkus: 60, maxPriceRatio: null, minSkus: 2 },
  // Our website: no platform limits.
  WEBSITE: { maxTiers: 2, maxSkus: Number.POSITIVE_INFINITY, maxPriceRatio: null, minSkus: 1 },
};
