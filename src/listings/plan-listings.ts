import { CatalogueProduct, ProviderProductInfo, normaliseProduct } from '../catalogue/catalogue';
import { DEFAULT_PRICING, PricingParams, defaultPriceMyr } from '../pricing/price-math';
import { CHANNELS, CHANNEL_LIMITS, Channel } from './channel-rules';
import { ChannelGrouping, groupForChannel } from './grouping';

/** Plans the listings of every channel from a provider catalogue, at default prices. */
export function planAllChannels(
  products: CatalogueProduct[],
  pricing: PricingParams = DEFAULT_PRICING,
  channels: Channel[] = CHANNELS,
): ChannelGrouping[] {
  const price = (p: CatalogueProduct) => defaultPriceMyr(p.netPriceUsd, pricing);
  return channels.map((ch) => groupForChannel(products, ch, CHANNEL_LIMITS[ch], price));
}

export function loadCatalogueFile(json: { data: { list: ProviderProductInfo[] } }): CatalogueProduct[] {
  return json.data.list.map(normaliseProduct);
}
