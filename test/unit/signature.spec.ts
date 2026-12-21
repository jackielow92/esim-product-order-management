import { createHash } from 'node:crypto';
import { flatten, signProviderPayload, signingString, verifyProviderSignature } from '../../src/provider/signature';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

describe('provider webhook signature', () => {
  it('matches the example in the spec', () => {
    const body = { foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' };
    expect(signingString(body)).toBe('bar2foo1foo_bar3foobar4');
    expect(signProviderPayload(body, 'S')).toBe(md5('S' + 'bar2foo1foo_bar3foobar4' + 'S'));
  });

  it('flattens nested objects with dot paths and skips null/empty values', () => {
    const body = { code: '0000', msg: '', data: { eventType: 1, orderInfo: { iccid: '89', imsi: null } } };
    expect(flatten(body)).toEqual([
      ['code', '0000'],
      ['data.eventType', '1'],
      ['data.orderInfo.iccid', '89'],
    ]);
  });

  it('flattens arrays with bracketed indexes', () => {
    const body = { data: { data: [{ iccid: '1', iccidOrderList: ['PV1', 'PV2'] }] } };
    expect(flatten(body).map(([k]) => k)).toEqual(['data.data[0].iccid', 'data.data[0].iccidOrderList[0]', 'data.data[0].iccidOrderList[1]']);
  });

  it('verifies a signed body and rejects tampering or a wrong secret', () => {
    const body: Record<string, unknown> = { code: '0000', data: { eventType: 5, data: [{ orderNo: 'PV1', orderStatus: 'INUSE' }] } };
    body.sign = signProviderPayload(body, 'secret');
    expect(verifyProviderSignature(body, 'secret')).toEqual({ valid: true, rule: 'index' });
    expect(verifyProviderSignature(body, 'other').valid).toBe(false);
    expect(verifyProviderSignature({ ...body, code: '5044' }, 'secret').valid).toBe(false);
    expect(verifyProviderSignature({ ...body, sign: 'nothex' }, 'secret').valid).toBe(false);
  });

  it('also accepts the other plausible array rules, and reports which one matched', () => {
    const body: Record<string, unknown> = { data: { data: [{ orderNo: 'PV1' }] } };
    const dot = { ...body, sign: signProviderPayload(body, 's', 'dot') };
    const json = { ...body, sign: signProviderPayload(body, 's', 'json') };
    expect(verifyProviderSignature(dot, 's')).toEqual({ valid: true, rule: 'dot' });
    expect(verifyProviderSignature(json, 's')).toEqual({ valid: true, rule: 'json' });
  });
});
