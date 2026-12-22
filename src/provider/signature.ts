/**
 * Provider webhook signature (docs/provider-api.md §7.5):
 *   1. every field except `sign`, skipping null/empty values
 *   2. nested objects flattened with dot paths (data.orderInfo.iccid)
 *   3. "key + value" strings sorted ascending (ASCII)
 *   4. md5(secret + joined + secret), lowercase hex
 *
 * The provider does not say how arrays are flattened. Our rule (ARRAY_RULE = 'index'):
 *   arrays are flattened like objects with a bracketed index: data.data[0].iccid,
 *   data.data[0].iccidOrderList[0].
 * Why: it is lossless (order and position are signed, so elements cannot be swapped or
 * dropped without breaking the signature), it extends the spec's own dot-path rule instead of
 * inventing a serialisation, and it treats arrays of objects and of strings the same way.
 *
 * Because the rule is a guess, verification also accepts the two other common conventions
 * (dot index `a.0.b`, and the array as compact JSON). All of them still require the secret,
 * so accepting them does not weaken the check; `verifyProviderSignature` reports which rule
 * matched so the first real event tells us the provider's actual rule and the others can be
 * removed.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export type ArrayRule = 'index' | 'dot' | 'json';
export const ARRAY_RULE: ArrayRule = 'index';

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.length === 0;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v as object).length === 0;
  return false;
}

export function flatten(body: Record<string, unknown>, rule: ArrayRule = ARRAY_RULE): [string, string][] {
  const out: [string, string][] = [];
  const walk = (value: unknown, path: string) => {
    if (isEmpty(value)) return;
    if (Array.isArray(value)) {
      if (rule === 'json') {
        out.push([path, JSON.stringify(value)]);
        return;
      }
      value.forEach((v, i) => walk(v, rule === 'index' ? `${path}[${i}]` : `${path}.${i}`));
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, path ? `${path}.${k}` : k);
      return;
    }
    out.push([path, String(value)]);
  };
  for (const [k, v] of Object.entries(body)) if (k !== 'sign') walk(v, k);
  return out;
}

export function signingString(body: Record<string, unknown>, rule: ArrayRule = ARRAY_RULE): string {
  return flatten(body, rule)
    .map(([k, v]) => k + v)
    .sort() // default sort compares UTF-16 code units = ASCII order for ASCII keys
    .join('');
}

export function signProviderPayload(body: Record<string, unknown>, secret: string, rule: ArrayRule = ARRAY_RULE): string {
  return createHash('md5').update(secret + signingString(body, rule) + secret, 'utf8').digest('hex');
}

export function verifyProviderSignature(
  body: Record<string, unknown>,
  secret: string,
): { valid: boolean; rule?: ArrayRule } {
  const given = typeof body.sign === 'string' ? body.sign.toLowerCase() : '';
  if (!/^[0-9a-f]{32}$/.test(given)) return { valid: false };
  for (const rule of ['index', 'dot', 'json'] as ArrayRule[]) {
    const expected = signProviderPayload(body, secret, rule);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return { valid: true, rule };
  }
  return { valid: false };
}
