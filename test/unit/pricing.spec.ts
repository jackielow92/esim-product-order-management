import { DEFAULT_PRICING, defaultPriceMyr, effectivePriceMyr, roundMoney } from '../../src/pricing/price-math';

describe('pricing', () => {
  it('applies the default rule: cost × 1.5 at 4.00 MYR/USD', () => {
    expect(defaultPriceMyr(2.88, DEFAULT_PRICING)).toBe(17.28); // China 1GB/day, 4 days
    expect(defaultPriceMyr(58.5, DEFAULT_PRICING)).toBe(351.0); // China Unlimited, 20 days
    expect(defaultPriceMyr(1.22, DEFAULT_PRICING)).toBe(7.32); // China 1GB data, 3 days
  });

  it('uses configurable FX and markup', () => {
    expect(defaultPriceMyr(10, { fxUsdMyr: 4.5, markup: 1.2 })).toBe(54);
  });

  it('an override wins over the rule', () => {
    expect(effectivePriceMyr(10, DEFAULT_PRICING, 49.9)).toBe(49.9);
    expect(effectivePriceMyr(10, DEFAULT_PRICING, null)).toBe(60);
  });

  it('rounds half up to sen without float artefacts', () => {
    expect(roundMoney(1.005)).toBe(1.01);
    expect(roundMoney(2.675)).toBe(2.68);
  });
});
