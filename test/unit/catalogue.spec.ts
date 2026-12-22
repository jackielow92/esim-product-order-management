import { ProviderProductInfo, normaliseProduct, sellerSkuFor } from '../../src/catalogue/catalogue';

const base: ProviderProductInfo = {
  productCode: 'A-0047-ES-AU-K7-D-5D/60D-Unlimited',
  productName: '[eSIM] China Unlimited 5 Days',
  productType: 'DAILY_PACK',
  countryCodeList: ['CN'],
  netPrice: 15.24,
  usagePeriod: 5,
  validityPeriod: 60,
  dataLimited: 'N',
  activeType: 'AUTO_ACTIVATE',
};

describe('catalogue normalisation', () => {
  it('detects Unlimited day passes with no highSpeed (CN/TH/SG/VN style)', () => {
    const n = normaliseProduct(base);
    expect(n).toMatchObject({ isUnlimited: true, dataGb: null, destinationCode: 'CN', cardType: 'K7' });
  });

  it('detects Unlimited day passes that claim highSpeed = 100GB (HK & MO style)', () => {
    const n = normaliseProduct({ ...base, productCode: 'A-0136-ES-AU-ab2-D-18D/60D-Unlimited', countryCodeList: ['MO', 'HK'], highSpeed: '100GB' });
    expect(n).toMatchObject({ isUnlimited: true, dataGb: null, destinationCode: 'HKMO', countryCodes: ['HK', 'MO'] });
  });

  it('reads per-day and total allowances', () => {
    expect(normaliseProduct({ ...base, productCode: 'A-0021-ES-AU-ab2-D-5D/60D-2GB', highSpeed: '2GB' }).dataGb).toBe(2);
    expect(
      normaliseProduct({ ...base, productCode: 'A-0021-ES-AU-T-7D/60D-20GB', productType: 'DATA_PACK', dataLimited: 'Y', dataTotal: 20, dataUnit: 'GB' }).dataGb,
    ).toBe(20);
  });

  it('builds a readable, unique seller SKU', () => {
    expect(sellerSkuFor(normaliseProduct(base))).toBe('CN-D-UNL-5D');
    expect(sellerSkuFor(normaliseProduct({ ...base, productCode: 'x-T-7D/60D-20GB', productType: 'DATA_PACK', dataTotal: 20, dataUnit: 'GB', usagePeriod: 7 }))).toBe('CN-P-20GB-7D');
  });
});
