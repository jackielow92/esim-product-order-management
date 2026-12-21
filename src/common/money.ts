import { Prisma } from '@prisma/client';

export type Dec = Prisma.Decimal;
export const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
export const ZERO = D(0);
export const sum = (values: Prisma.Decimal.Value[]) => values.reduce<Prisma.Decimal>((a, v) => a.plus(v), ZERO);
export const money = (v: Prisma.Decimal.Value) => D(v).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/**
 * Split an amount into n parts that add up exactly (cent remainder goes to the first parts).
 * Used to allocate one refund amount over several eSIMs.
 */
export function splitEvenly(total: Prisma.Decimal.Value, n: number): Prisma.Decimal[] {
  if (n <= 0) return [];
  const cents = D(total).times(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  const base = Math.floor(cents / n);
  const rest = cents - base * n;
  return Array.from({ length: n }, (_, i) => D(base + (i < rest ? 1 : 0)).dividedBy(100));
}

/** Allocate a total proportionally to weights, exact to the cent (largest remainder). */
export function allocate(total: Prisma.Decimal.Value, weights: Prisma.Decimal.Value[]): Prisma.Decimal[] {
  const ws = weights.map((w) => D(w));
  const wsum = sum(ws);
  if (ws.length === 0) return [];
  if (wsum.isZero()) return splitEvenly(total, ws.length);
  const cents = D(total).times(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
  const raw = ws.map((w) => cents.times(w).dividedBy(wsum));
  const floors = raw.map((r) => r.floor());
  let rest = cents.minus(sum(floors)).toNumber();
  const order = raw.map((r, i) => ({ i, frac: r.minus(r.floor()).toNumber() })).sort((a, b) => b.frac - a.frac);
  const out = [...floors];
  for (const { i } of order) {
    if (rest <= 0) break;
    out[i] = out[i].plus(1);
    rest--;
  }
  return out.map((c) => c.dividedBy(100));
}
