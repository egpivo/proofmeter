import { describe, expect, it } from "vitest";
import {
  buildSummaries,
  DEFAULT_SUMMARY_CONFIG,
  type ReceiptPoint,
  type SummaryInput,
  sessionRemainingPct,
  spendingRate,
} from "../src/summaries.js";

const NOW = 1_800_000_000;
const C = "0xc1";
const X = "0xc2";
const pt = (session: string, amount: number, agoSec: number): ReceiptPoint => ({
  session,
  amountRaw: BigInt(amount),
  timestamp: NOW - agoSec,
});

describe("R1 spending rate (13)", () => {
  it("computes current 10-min spend vs average 10-min spend over the preceding 60 min", () => {
    // baseline [NOW-4200, NOW-600): 6 receipts x 10,000 = 60,000 over 6 buckets -> 10,000 per window
    const base = [700, 1300, 1900, 2500, 3100, 3700].map((ago) => pt(C, 10_000, ago));
    // current window: 7 x 10,000 = 70,000
    const cur = [10, 60, 120, 200, 300, 400, 599].map((ago) => pt(C, 10_000, ago));
    const r = spendingRate([...base, ...cur], NOW);
    expect(r).toEqual({
      status: "ok",
      currentRaw: 70_000n,
      baselineAvgRaw: 10_000,
      ratio: 7,
      baselineObservations: 6,
    });
  });

  it("window boundaries are half-open: [start, end)", () => {
    const pts = [pt(C, 1, 600), pt(C, 1, 0), pt(C, 1, 4200), pt(C, 1, 4201)];
    // ago=600 is the first second of the current window; ago=0 (== now) is excluded;
    // ago=4200 is the first second of the baseline; ago=4201 is outside.
    const r = spendingRate(pts, NOW, { ...DEFAULT_SUMMARY_CONFIG, minBaselineObservations: 1 });
    expect(r.status).toBe("ok");
    if (r.status === "ok") {
      expect(r.currentRaw).toBe(1n);
      expect(r.baselineObservations).toBe(1);
    }
  });

  it("raises a rate exception at or above the configurable threshold", () => {
    const base = [700, 1300, 1900].map((ago) => pt(C, 10_000, ago)); // 30,000 / 6 = 5,000 per window
    const cur = [pt(C, 10_000, 10), pt(C, 5_000, 20)]; // 15,000 -> 3x
    const input: SummaryInput = {
      now: NOW,
      sessions: [
        {
          label: "Claude",
          address: C,
          sessionCap: 100_000n,
          spent: 45_000n,
          revoked: false,
          expiry: NOW + 1,
        },
      ],
      receipts: [...base, ...cur],
      attempts: [],
      revocations: [],
      ownerCap: 1_000_000n,
      ownerSpent: 45_000n,
    };
    const items = buildSummaries(input);
    expect(items.find((i) => i.code === "rate_spike")?.text).toBe(
      "Claude spent 3x its baseline rate in 10 minutes.",
    );
    const higher = buildSummaries(input, { ...DEFAULT_SUMMARY_CONFIG, rateMultiplierThreshold: 4 });
    expect(higher.find((i) => i.code === "rate_spike")).toBeUndefined();
    expect(higher.find((i) => i.code === "rate_normal")?.text).toBe(
      "Claude is spending at 3x its baseline rate.",
    );
  });

  it("session budget, revocation, owner-cap and blocked-attempt summaries carry their source", () => {
    const items = buildSummaries({
      now: NOW,
      sessions: [
        { label: "Claude", address: C, sessionCap: 30_000n, spent: 10_000n, revoked: true, expiry: NOW + 1 },
        { label: "Codex", address: X, sessionCap: 30_000n, spent: 21_000n, revoked: false, expiry: NOW + 1 },
      ],
      receipts: [],
      attempts: [1, 2, 3].map((i) => ({
        ts: NOW - i * 60,
        source: "mcp-server" as const,
        stage: "simulation" as const,
        outcome: "blocked" as const,
        runtime: "codex",
        session: X,
        reason: "VelocityCapExceeded",
      })),
      revocations: [{ session: C }],
      ownerCap: 30_000n,
      ownerSpent: 30_000n,
    });
    const by = (code: string) => items.filter((i) => i.code === code);
    expect(by("session_budget")).toEqual([
      {
        kind: "summary",
        source: "derived",
        code: "session_budget",
        subject: "Codex",
        text: "Codex has 30% of its session budget remaining.",
      },
    ]);
    expect(by("session_revoked")[0]).toMatchObject({
      source: "onchain",
      text: "Claude session was revoked successfully.",
    });
    expect(by("blocked_attempts")[0]).toMatchObject({
      kind: "exception",
      source: "offchain-telemetry",
      text: "3 payment attempts were blocked by VelocityCapExceeded (off-chain telemetry, last 60 min).",
    });
    expect(by("owner_cap_exhausted")[0]).toMatchObject({ kind: "exception", source: "onchain" });
  });

  it("flags low session budget as an exception at the configured threshold", () => {
    expect(sessionRemainingPct({ sessionCap: 30_000n, spent: 24_000n })).toBe(20);
    const items = buildSummaries({
      now: NOW,
      sessions: [
        { label: "Codex", address: X, sessionCap: 30_000n, spent: 24_000n, revoked: false, expiry: NOW },
      ],
      receipts: [],
      attempts: [],
      revocations: [],
      ownerCap: 0n,
      ownerSpent: 0n,
    });
    expect(items.find((i) => i.code === "session_budget")?.kind).toBe("exception");
  });
});

describe("R1 insufficient baseline (14)", () => {
  it("no history -> Insufficient baseline, never an anomaly", () => {
    const r = spendingRate([pt(C, 10_000_000, 5)], NOW);
    expect(r.status).toBe("insufficient_baseline");
    const items = buildSummaries({
      now: NOW,
      sessions: [{ label: "Claude", address: C, sessionCap: 1n, spent: 0n, revoked: false, expiry: NOW + 1 }],
      receipts: [pt(C, 10_000_000, 5)],
      attempts: [],
      revocations: [],
      ownerCap: 0n,
      ownerSpent: 0n,
    });
    expect(items.some((i) => i.code === "rate_spike")).toBe(false);
    expect(items.find((i) => i.code === "rate_insufficient_baseline")?.text).toMatch(
      /^Claude: Insufficient baseline/,
    );
  });

  it("too few baseline observations -> insufficient", () => {
    const r = spendingRate([pt(C, 10_000, 700), pt(C, 10_000, 800), pt(C, 50_000, 10)], NOW);
    expect(r).toMatchObject({ status: "insufficient_baseline", baselineObservations: 2 });
  });

  it("zero-value baseline -> insufficient", () => {
    const r = spendingRate([pt(C, 0, 700), pt(C, 0, 800), pt(C, 0, 900), pt(C, 10_000, 10)], NOW);
    expect(r).toMatchObject({ status: "insufficient_baseline", reason: "zero baseline" });
  });

  it("other sessions' receipts do not count toward a session's baseline", () => {
    const items = buildSummaries({
      now: NOW,
      sessions: [{ label: "Claude", address: C, sessionCap: 1n, spent: 0n, revoked: false, expiry: NOW + 1 }],
      receipts: [700, 800, 900].map((a) => pt(X, 10_000, a)),
      attempts: [],
      revocations: [],
      ownerCap: 0n,
      ownerSpent: 0n,
    });
    expect(items.some((i) => i.code === "rate_insufficient_baseline")).toBe(true);
  });
});
