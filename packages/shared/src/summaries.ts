import { attemptTime, type PaymentAttempt } from "./telemetry.js";

/**
 * Deterministic aggregation rules for the Owner Dashboard. Every item states its source:
 *  - "onchain": read from vault state or vault events;
 *  - "offchain-telemetry": from labelled payment-attempt telemetry (never on-chain events);
 *  - "derived": computed from on-chain facts by the rules below.
 */
export type SummarySource = "onchain" | "offchain-telemetry" | "derived";

export interface SummaryItem {
  kind: "summary" | "exception";
  source: SummarySource;
  code: string;
  text: string;
  subject?: string;
}

export interface SummaryConfig {
  /** Current spending window (seconds). */
  windowSec: number;
  /** Baseline period immediately before the current window (seconds); split into windowSec buckets. */
  baselineSec: number;
  /** Minimum number of receipts inside the baseline period. */
  minBaselineObservations: number;
  /** current / baseline ratio at or above which a rate exception is raised. */
  rateMultiplierThreshold: number;
  /** Session budget remaining (%) at or below which an exception is raised. */
  lowBudgetPct: number;
  /** Look-back for off-chain blocked-attempt counts (seconds). */
  attemptWindowSec: number;
}

export const DEFAULT_SUMMARY_CONFIG: SummaryConfig = {
  windowSec: 600,
  baselineSec: 3600,
  minBaselineObservations: 3,
  rateMultiplierThreshold: 3,
  lowBudgetPct: 20,
  attemptWindowSec: 3600,
};

/**
 * Explicit demo override (local Anvil / short live demos): 5-minute windows against a 15-minute
 * baseline so rate-spike and baseline summaries are reproducible in about 10 minutes.
 * Production keeps DEFAULT_SUMMARY_CONFIG.
 */
export const DEMO_SUMMARY_CONFIG: SummaryConfig = {
  ...DEFAULT_SUMMARY_CONFIG,
  windowSec: 300,
  baselineSec: 900,
  minBaselineObservations: 3,
  rateMultiplierThreshold: 3,
};

export function summaryConfigFor(profile: string | undefined): SummaryConfig {
  if (profile === undefined || profile === "" || profile === "default") return DEFAULT_SUMMARY_CONFIG;
  if (profile === "demo") return DEMO_SUMMARY_CONFIG;
  throw new Error(`unknown summary profile "${profile}" (expected "default" or "demo")`);
}

export interface ReceiptPoint {
  session: string;
  amountRaw: bigint;
  timestamp: number;
}

export type RateResult =
  | { status: "insufficient_baseline"; currentRaw: bigint; baselineObservations: number; reason: string }
  | { status: "ok"; currentRaw: bigint; baselineAvgRaw: number; ratio: number; baselineObservations: number };

/**
 * Rule R1: compare spend in [now - windowSec, now) with the average per-window spend over
 * [now - windowSec - baselineSec, now - windowSec). Requires a non-zero baseline and at least
 * minBaselineObservations receipts in the baseline period; otherwise "insufficient baseline".
 */
export function spendingRate(points: ReceiptPoint[], now: number, cfg = DEFAULT_SUMMARY_CONFIG): RateResult {
  const curStart = now - cfg.windowSec;
  const baseStart = curStart - cfg.baselineSec;
  let currentRaw = 0n;
  let baseRaw = 0n;
  let baseObs = 0;
  for (const p of points) {
    if (p.timestamp >= curStart && p.timestamp < now) currentRaw += p.amountRaw;
    else if (p.timestamp >= baseStart && p.timestamp < curStart) {
      baseRaw += p.amountRaw;
      baseObs++;
    }
  }
  if (baseObs < cfg.minBaselineObservations)
    return {
      status: "insufficient_baseline",
      currentRaw,
      baselineObservations: baseObs,
      reason: `${baseObs} receipt(s) in baseline, need ${cfg.minBaselineObservations}`,
    };
  if (baseRaw === 0n)
    return {
      status: "insufficient_baseline",
      currentRaw,
      baselineObservations: baseObs,
      reason: "zero baseline",
    };
  const buckets = cfg.baselineSec / cfg.windowSec;
  const baselineAvgRaw = Number(baseRaw) / buckets;
  return {
    status: "ok",
    currentRaw,
    baselineAvgRaw,
    ratio: Number(currentRaw) / baselineAvgRaw,
    baselineObservations: baseObs,
  };
}

const fmtRatio = (r: number) => (Number.isInteger(r) ? `${r}` : r.toFixed(1));

export interface SessionSnapshot {
  label: string;
  address: string;
  sessionCap: bigint;
  spent: bigint;
  revoked: boolean;
  expiry: number;
}

/** Rule R2: floor percentage of session cap remaining. */
export function sessionRemainingPct(s: Pick<SessionSnapshot, "sessionCap" | "spent">): number {
  if (s.sessionCap === 0n) return 0;
  const rem = s.sessionCap > s.spent ? s.sessionCap - s.spent : 0n;
  return Number((rem * 100n) / s.sessionCap);
}

export interface SummaryInput {
  now: number;
  sessions: SessionSnapshot[];
  receipts: ReceiptPoint[];
  attempts: PaymentAttempt[];
  revocations: Array<{ session: string; timestamp?: number }>;
  ownerCap: bigint;
  ownerSpent: bigint;
}

export function buildSummaries(input: SummaryInput, cfg = DEFAULT_SUMMARY_CONFIG): SummaryItem[] {
  const out: SummaryItem[] = [];
  const label = (addr: string) =>
    input.sessions.find((s) => s.address.toLowerCase() === addr.toLowerCase())?.label ?? addr;

  // R3: owner budget
  const ownerRem = input.ownerCap > input.ownerSpent ? input.ownerCap - input.ownerSpent : 0n;
  if (input.ownerCap > 0n && ownerRem === 0n)
    out.push({
      kind: "exception",
      source: "onchain",
      code: "owner_cap_exhausted",
      text: "Owner cap is exhausted: no further payments can succeed until the Owner raises it.",
    });

  for (const s of input.sessions) {
    // R1: spending rate
    const rate = spendingRate(
      input.receipts.filter((r) => r.session.toLowerCase() === s.address.toLowerCase()),
      input.now,
      cfg,
    );
    if (rate.status === "insufficient_baseline")
      out.push({
        kind: "summary",
        source: "derived",
        code: "rate_insufficient_baseline",
        subject: s.label,
        text: `${s.label}: Insufficient baseline (${rate.reason}).`,
      });
    else if (rate.ratio >= cfg.rateMultiplierThreshold)
      out.push({
        kind: "exception",
        source: "derived",
        code: "rate_spike",
        subject: s.label,
        text: `${s.label} spent ${fmtRatio(rate.ratio)}x its baseline rate in ${cfg.windowSec / 60} minutes.`,
      });
    else
      out.push({
        kind: "summary",
        source: "derived",
        code: "rate_normal",
        subject: s.label,
        text: `${s.label} is spending at ${fmtRatio(rate.ratio)}x its baseline rate.`,
      });

    // R2: session budget
    if (!s.revoked) {
      const pct = sessionRemainingPct(s);
      out.push({
        kind: pct <= cfg.lowBudgetPct ? "exception" : "summary",
        source: "derived",
        code: "session_budget",
        subject: s.label,
        text: `${s.label} has ${pct}% of its session budget remaining.`,
      });
    }
  }

  // R4: revocations (on-chain SessionKeyRevoked events)
  for (const r of input.revocations)
    out.push({
      kind: "summary",
      source: "onchain",
      code: "session_revoked",
      subject: label(r.session),
      text: `${label(r.session)} session was revoked successfully.`,
    });

  // R5: blocked attempts by reason (off-chain telemetry only)
  const since = input.now - cfg.attemptWindowSec;
  const counts = new Map<string, number>();
  for (const a of input.attempts)
    if (a.outcome === "blocked" && attemptTime(a) >= since && attemptTime(a) <= input.now) {
      const k = a.reason ?? "unknown";
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  for (const [reason, n] of [...counts.entries()].sort())
    out.push({
      kind: "exception",
      source: "offchain-telemetry",
      code: "blocked_attempts",
      text: `${n} payment attempt${n === 1 ? " was" : "s were"} blocked by ${reason} (off-chain telemetry, last ${cfg.attemptWindowSec / 60} min).`,
    });

  return out;
}
