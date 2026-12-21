import { allocate, splitEvenly, sum } from '../../src/common/money';
import { deriveOrderStatus } from '../../src/orders/order-status';
import { classifyProviderError } from '../../src/provider/provider.types';
import { usageStageOf } from '../../src/refunds/refund.service';

describe('money allocation', () => {
  it('splits to the cent with no remainder lost', () => {
    expect(splitEvenly(10, 3).map(Number)).toEqual([3.34, 3.33, 3.33]);
    const parts = allocate(100, [1, 1, 1]);
    expect(sum(parts).toNumber()).toBe(100);
    expect(allocate(50, [30, 10]).map(Number)).toEqual([37.5, 12.5]);
  });
});

describe('order status', () => {
  const s = (...statuses: string[]) => deriveOrderStatus(statuses.map((status) => ({ status: status as any })));
  it('derives from unit statuses', () => {
    expect(s('PENDING', 'PENDING')).toBe('RECEIVED');
    expect(s('PURCHASING', 'DELIVERED')).toBe('FULFILLING');
    expect(s('DELIVERED', 'DELIVERED')).toBe('FULFILLED');
    expect(s('DELIVERED', 'FAILED')).toBe('ATTENTION');
    expect(s('DELIVERED', 'REFUNDED', 'DELIVERED')).toBe('PARTIALLY_REFUNDED');
    expect(s('REFUNDED', 'CANCELLED')).toBe('REFUNDED');
    expect(s('CANCELLED')).toBe('CANCELLED');
  });
});

describe('provider error classification', () => {
  it('retries with the same key only when the outcome is unknown or transient', () => {
    expect(classifyProviderError('0429')).toBe('RETRY_SAME_KEY');
    expect(classifyProviderError('2000')).toBe('RETRY_SAME_KEY');
    expect(classifyProviderError('5000', '5000')).toBe('RETRY_SAME_KEY');
    expect(classifyProviderError('5000', '4010')).toBe('HOLD');
    expect(classifyProviderError('5000', '4013')).toBe('REJECTED');
    expect(classifyProviderError('1003')).toBe('REJECTED');
  });
});

describe('usage stage', () => {
  it('tells "before activation" from "after use"', () => {
    expect(usageStageOf({ status: 'PENDING', providerOrderStatus: null })).toBe('NOT_PURCHASED');
    expect(usageStageOf({ status: 'DELIVERED', providerOrderStatus: 'NOTACTIVE' })).toBe('NOT_ACTIVATED');
    expect(usageStageOf({ status: 'DELIVERED', providerOrderStatus: 'INUSE' })).toBe('IN_USE');
    expect(usageStageOf({ status: 'DELIVERED', providerOrderStatus: 'USED' })).toBe('ENDED');
  });
});
