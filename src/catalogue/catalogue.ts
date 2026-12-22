/**
 * Normalising the provider catalogue (docs/provider-api.md §4.1 ProductInfo) into the
 * attributes the rest of the system groups, prices and sells by.
 *
 * Pure functions only: no database, so the grouping engine and its tests can use them directly.
 */

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

/** Raw ProductInfo as returned by POST /eSIMApi/v2/products/list. */
export interface ProviderProductInfo {
  productCode: string;
  productName: string;
  productType: ProductType;
  countryCodeList: string[];
  mccList?: string[];
  netPrice: number | string;
  periodType?: number;
  usagePeriod: number;
  validityPeriod: number;
  dataLimited: 'Y' | 'N';
  dataTotal?: number;
  dataUnit?: string;
  highSpeed?: string;
  limitSpeed?: string;
  activeType: string;
  ruleDesc?: string;
  cardType?: string;
  lastModifiedTime?: string;
}

export interface Destination {
  code: string;
  name: string;
  countryCodes: string[];
}

/**
 * A destination is the *set* of countries a product covers. Hong Kong & Macau products cover
 * both HK and MO, so they form one destination "HKMO" rather than being listed twice.
 */
export const DESTINATIONS: Destination[] = [
  { code: 'CN', name: 'China', countryCodes: ['CN'] },
  { code: 'TH', name: 'Thailand', countryCodes: ['TH'] },
  { code: 'SG', name: 'Singapore', countryCodes: ['SG'] },
  { code: 'VN', name: 'Vietnam', countryCodes: ['VN'] },
  { code: 'HKMO', name: 'Hong Kong & Macau', countryCodes: ['HK', 'MO'] },
];

export function destinationCodeFor(countryCodes: string[]): string {
  const key = [...countryCodes].sort().join('');
  const match = DESTINATIONS.find((d) => [...d.countryCodes].sort().join('') === key);
  // Unknown combinations still get a stable code, so a new provider destination is not lost.
  return match ? match.code : key;
}

export function destinationName(code: string): string {
  return DESTINATIONS.find((d) => d.code === code)?.name ?? code;
}

/** The attributes the grouping engine works on. */
export interface CatalogueProduct {
  productCode: string;
  productName: string;
  productType: ProductType;
  destinationCode: string;
  countryCodes: string[];
  /** GB per day (DAILY_PACK) or GB in total (DATA_PACK); null when unlimited. */
  dataGb: number | null;
  isUnlimited: boolean;
  usageDays: number;
  validityDays: number;
  netPriceUsd: number;
  cardType: string | null;
  activeType: string;
}

function parseGb(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(GB|MB)$/i.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2].toUpperCase() === 'MB' ? n / 1024 : n;
}

/**
 * Card type is not in this catalogue export, but the productCode embeds it as the 5th
 * dash-separated segment (A-0047-ES-AU-**K7**-…, A-0021-ES-AU-**T**-…). Prefer the field when present.
 */
export function cardTypeFrom(p: ProviderProductInfo): string | null {
  if (p.cardType) return p.cardType;
  const seg = p.productCode.split('-')[4];
  return seg ?? null;
}

/**
 * Unlimited day passes are not described consistently by the provider:
 * CN/TH/SG/VN ones have no `highSpeed` at all ("Unlimited data every day"), while the HK & MO
 * ones claim `highSpeed = 100GB` per day. Every one of them has a productCode ending in
 * `-Unlimited`, which is the provider's unchangeable id, so that is what we trust.
 */
export function isUnlimitedProduct(p: ProviderProductInfo): boolean {
  return p.productType === 'DAILY_PACK' && /-Unlimited$/i.test(p.productCode);
}

export function normaliseProduct(p: ProviderProductInfo): CatalogueProduct {
  const isUnlimited = isUnlimitedProduct(p);
  let dataGb: number | null = null;
  if (!isUnlimited) {
    dataGb =
      p.productType === 'DATA_PACK'
        ? p.dataUnit?.toUpperCase() === 'MB'
          ? (p.dataTotal ?? 0) / 1024
          : (p.dataTotal ?? null)
        : parseGb(p.highSpeed);
  }
  return {
    productCode: p.productCode,
    productName: p.productName,
    productType: p.productType,
    destinationCode: destinationCodeFor(p.countryCodeList),
    countryCodes: [...p.countryCodeList].sort(),
    dataGb,
    isUnlimited,
    usageDays: p.usagePeriod,
    validityDays: p.validityPeriod,
    netPriceUsd: Number(p.netPrice),
    cardType: cardTypeFrom(p),
    activeType: p.activeType,
  };
}

/** Human label of the data option, e.g. "1GB", "Unlimited". */
export function dataLabel(p: Pick<CatalogueProduct, 'dataGb' | 'isUnlimited'>): string {
  return p.isUnlimited ? 'Unlimited' : `${p.dataGb}GB`;
}

/** Sort key of a data option: unlimited sorts after every finite allowance. */
export function dataSortKey(p: Pick<CatalogueProduct, 'dataGb' | 'isUnlimited'>): number {
  return p.isUnlimited ? Number.MAX_SAFE_INTEGER : (p.dataGb ?? 0);
}

/** Seller SKU we put on the marketplaces; stable, readable and the same on every channel. */
export function sellerSkuFor(p: CatalogueProduct): string {
  const type = p.productType === 'DAILY_PACK' ? 'D' : 'P';
  const data = p.isUnlimited ? 'UNL' : `${p.dataGb}GB`;
  return `${p.destinationCode}-${type}-${data}-${p.usageDays}D`;
}
