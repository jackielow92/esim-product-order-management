/**
 * Pricing arithmetic, free of I/O so it is trivially testable.
 * Money is handled in Decimal in the database; here numbers are rounded to sen (2 dp)
 * at the single point where a selling price is produced.
 */

export interface PricingParams {
  /** MYR per 1 USD. */
  fxUsdMyr: number;
  /** Selling price = cost × markup (1.5 = 50% on cost). */
  markup: number;
}

export const DEFAULT_PRICING: PricingParams = { fxUsdMyr: 4.0, markup: 1.5 };

/** Round half away from zero to 2 decimals, avoiding binary float artefacts (1.005 → 1.01). */
export function roundMoney(n: number): number {
  return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
}

export function defaultPriceMyr(netPriceUsd: number, params: PricingParams): number {
  return roundMoney(netPriceUsd * params.fxUsdMyr * params.markup);
}

/** The price a variation sells for on its channel: the admin override wins over the rule. */
export function effectivePriceMyr(
  netPriceUsd: number,
  params: PricingParams,
  overrideMyr: number | null | undefined,
): number {
  return overrideMyr !== null && overrideMyr !== undefined ? roundMoney(overrideMyr) : defaultPriceMyr(netPriceUsd, params);
}
