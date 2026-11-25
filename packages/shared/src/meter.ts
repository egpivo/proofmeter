/**
 * Agent- and owner-facing velocity meter math. Mirrors the vault's decay rule
 * acc(t) = acc0 * 2^(-t / halfLife). Results are DERIVED ESTIMATES: the vault uses PRBMath
 * fixed-point exp2, other payments may happen meanwhile, and block timestamps are discrete.
 */

const UD = 10n ** 18n;

/** Accumulator (UD60x18 raw-unit value) -> raw token units as a float. */
export function accumulatorToRaw(accUD60x18: bigint): number {
  return Number(accUD60x18 / 10n ** 12n) / 1e6;
}

/**
 * Seconds until a payment of `amountRaw` fits under `capRaw`, assuming no other payments.
 * 0 when it fits now; null when it can never fit (amount above cap, or no velocity configured).
 * Rounded up with a 1-second safety margin.
 */
export function estimateRetryAfterSec(p: {
  accumulatorUD60x18: bigint;
  velocityCapRaw: bigint;
  halfLifeSec: number;
  amountRaw: bigint;
}): number | null {
  if (p.halfLifeSec <= 0 || p.amountRaw > p.velocityCapRaw) return null;
  const acc = accumulatorToRaw(p.accumulatorUD60x18);
  const room = Number(p.velocityCapRaw - p.amountRaw);
  if (p.accumulatorUD60x18 + p.amountRaw * UD <= p.velocityCapRaw * UD) return 0; // same test as the vault
  if (room <= 0) return null; // amount == cap: needs the accumulator to reach exactly zero, never happens
  return Math.ceil(p.halfLifeSec * Math.log2(acc / room)) + 1;
}

export interface ProjectionPoint {
  tSec: number;
  accumulatorRaw: number;
}

/** Derived decay projection assuming NO new payments (not historical observations). */
export function decayProjection(accUD60x18: bigint, halfLifeSec: number, points = 17, horizonHalfLives = 4) {
  const acc = accumulatorToRaw(accUD60x18);
  const out: ProjectionPoint[] = [];
  if (halfLifeSec <= 0) return out;
  for (let i = 0; i < points; i++) {
    const t = Math.round((i * horizonHalfLives * halfLifeSec) / (points - 1));
    out.push({ tSec: t, accumulatorRaw: acc * 2 ** (-t / halfLifeSec) });
  }
  return out;
}

export interface MeterSnapshot {
  /** Accumulator in raw token units (floor of the UD60x18 value). */
  accumulatorRaw: string;
  velocityCapRaw: string;
  halfLifeSec: number;
  remainingSessionBudgetRaw: string;
  remainingOwnerBudgetRaw: string;
  /** For a payment of `forAmountRaw`. Derived estimate; null = cannot fit at any time. */
  estimatedRetryAfterSec: number | null;
  forAmountRaw: string;
  estimateNote: string;
}

export const ESTIMATE_NOTE =
  "estimatedRetryAfterSec is a derived estimate from halfLife assuming no other payments; it is not a guarantee.";

export function meterSnapshot(p: {
  accumulatorUD60x18: bigint;
  velocityCapRaw: bigint;
  halfLifeSec: number;
  sessionCapRaw: bigint;
  sessionSpentRaw: bigint;
  ownerCapRaw: bigint;
  ownerSpentRaw: bigint;
  forAmountRaw: bigint;
}): MeterSnapshot {
  const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  return {
    accumulatorRaw: (p.accumulatorUD60x18 / UD).toString(),
    velocityCapRaw: p.velocityCapRaw.toString(),
    halfLifeSec: p.halfLifeSec,
    remainingSessionBudgetRaw: sub(p.sessionCapRaw, p.sessionSpentRaw).toString(),
    remainingOwnerBudgetRaw: sub(p.ownerCapRaw, p.ownerSpentRaw).toString(),
    estimatedRetryAfterSec: estimateRetryAfterSec({
      accumulatorUD60x18: p.accumulatorUD60x18,
      velocityCapRaw: p.velocityCapRaw,
      halfLifeSec: p.halfLifeSec,
      amountRaw: p.forAmountRaw,
    }),
    forAmountRaw: p.forAmountRaw.toString(),
    estimateNote: ESTIMATE_NOTE,
  };
}
