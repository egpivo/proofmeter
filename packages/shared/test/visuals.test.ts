import { describe, expect, it } from "vitest";
import { decayProjection, estimateRetryAfterSec, meterSnapshot } from "../src/meter.js";
import { DEFAULT_SUMMARY_CONFIG, DEMO_SUMMARY_CONFIG, summaryConfigFor } from "../src/summaries.js";
import type { PaymentAttempt } from "../src/telemetry.js";
import {
  activeVelocityBlock,
  buildBudgetBar,
  buildTimeline,
  makeLabeler,
  NO_BROADCAST_LABEL,
  type ReceiptFact,
} from "../src/visuals.js";

const UD = 10n ** 18n;
const C = "0x00000000000000000000000000000000000000c1";
const X = "0x00000000000000000000000000000000000000c2";
const VAULT = "0x00000000000000000000000000000000000000aa";
const label = makeLabeler({ [C]: "Claude", [X]: "Codex" });
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const rc = (session: string, amount: number, ts: number, gen = 1n, n = ts): ReceiptFact => ({
  session,
  amountRaw: BigInt(amount),
  timestamp: ts,
  txHash: tx(n),
  requestId: tx(n + 1_000_000),
  sessionGeneration: gen,
});
const blocked = (
  session: string,
  runtime: string,
  ts: number,
  extra: Partial<PaymentAttempt> = {},
): PaymentAttempt => ({
  ts: 1,
  chainTs: ts,
  source: "mcp-server",
  stage: "simulation",
  outcome: "blocked",
  runtime,
  session,
  amountRaw: "10000",
  reason: "VelocityCapExceeded",
  ...extra,
});

describe("summary profiles", () => {
  it("production defaults are preserved; demo override is explicit", () => {
    expect(summaryConfigFor(undefined)).toBe(DEFAULT_SUMMARY_CONFIG);
    expect(DEFAULT_SUMMARY_CONFIG).toMatchObject({ windowSec: 600, baselineSec: 3600 });
    expect(summaryConfigFor("demo")).toMatchObject({
      windowSec: 300,
      baselineSec: 900,
      minBaselineObservations: 3,
      rateMultiplierThreshold: 3,
    });
    expect(summaryConfigFor("demo")).toBe(DEMO_SUMMARY_CONFIG);
    expect(() => summaryConfigFor("fast")).toThrow();
  });
});

describe("meter (derived estimates)", () => {
  const base = { velocityCapRaw: 30_000n, halfLifeSec: 120, amountRaw: 10_000n };
  it("0 when the payment fits now, using the vault's exact comparison", () => {
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 20_000n * UD })).toBe(0);
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 20_000n * UD + 1n })).toBeGreaterThan(0);
  });
  it("one half-life (+1 s margin) when the accumulator must halve", () => {
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 40_000n * UD })).toBe(121);
  });
  it("null when it can never fit", () => {
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 0n, amountRaw: 30_001n })).toBeNull();
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 1n, amountRaw: 30_000n })).toBeNull();
    expect(estimateRetryAfterSec({ ...base, accumulatorUD60x18: 50_000n * UD, halfLifeSec: 0 })).toBeNull();
  });
  it("snapshot reports remaining budgets and labels the estimate", () => {
    const m = meterSnapshot({
      accumulatorUD60x18: 25_000n * UD,
      velocityCapRaw: 30_000n,
      halfLifeSec: 120,
      sessionCapRaw: 60_000n,
      sessionSpentRaw: 60_000n,
      ownerCapRaw: 120_000n,
      ownerSpentRaw: 70_000n,
      forAmountRaw: 10_000n,
    });
    expect(m).toMatchObject({
      accumulatorRaw: "25000",
      remainingSessionBudgetRaw: "0",
      remainingOwnerBudgetRaw: "50000",
      estimatedRetryAfterSec: 40, // ceil(120 * log2(25000 / 20000)) + 1
    });
    expect(m.estimateNote).toMatch(/derived estimate/);
  });
  it("projection halves every half-life", () => {
    const pts = decayProjection(32_000n * UD, 120);
    expect(pts[0]).toEqual({ tSec: 0, accumulatorRaw: 32_000 });
    expect(pts.find((p) => p.tSec === 120)?.accumulatorRaw).toBeCloseTo(16_000, 9);
    expect(pts.at(-1)).toEqual({ tSec: 480, accumulatorRaw: 2_000 });
  });
});

describe("budget bar reconciliation", () => {
  const receipts = [rc(C, 10_000, 1), rc(X, 10_000, 2), rc(X, 10_000, 3, 2n)];
  const bar = (ownerSpent: bigint, indexed: bigint | undefined, head = 100n) =>
    buildBudgetBar({
      ownerCapRaw: 120_000n,
      ownerSpentRaw: ownerSpent,
      receipts,
      label,
      indexedToBlock: indexed,
      headBlock: head,
    });
  it("groups by runtime across generations and reconciles", () => {
    const b = bar(30_000n, 100n);
    expect(b.segments.map((s) => [s.runtime, s.amountRaw, s.generations.length])).toEqual([
      ["Claude", "10000", 1],
      ["Codex", "20000", 2],
    ]);
    expect(b.reconciliation.status).toBe("reconciled");
    expect(b.remainingRaw).toBe("90000");
  });
  it("shows a discrepancy instead of hiding it", () => {
    expect(bar(40_000n, 100n).reconciliation).toMatchObject({
      status: "discrepancy",
      differenceRaw: "10000",
    });
  });
  it("a zero difference is reconciled during normal indexer lag (informational, not a warning)", () => {
    const r = bar(30_000n, 90n).reconciliation;
    expect(r.status).toBe("reconciled");
    expect(r.message).toBe(
      "Sum of indexed Receipts equals on-chain ownerSpent. The indexer is 10 blocks behind the chain head (normal sync).",
    );
    expect(r.message).not.toMatch(/may be incomplete|differs/);
  });
  it("a non-zero difference while lagging is reported as incomplete indexing", () => {
    expect(bar(40_000n, 90n).reconciliation).toMatchObject({
      status: "indexing_incomplete",
      differenceRaw: "10000",
    });
    expect(bar(40_000n, undefined).reconciliation.status).toBe("indexing_incomplete");
  });
  it("more indexed Receipts than ownerSpent is a discrepancy even while lagging", () => {
    expect(bar(20_000n, 90n).reconciliation.status).toBe("discrepancy");
  });
  it("a non-zero difference with the indexer caught up stays a discrepancy", () => {
    expect(bar(20_000n, 100n).reconciliation).toMatchObject({
      status: "discrepancy",
      differenceRaw: "-10000",
    });
  });
});

describe("velocity gauge state transitions", () => {
  it("ok -> blocked -> cleared by that runtime's next payment (not another runtime's)", () => {
    expect(activeVelocityBlock({ attempts: [], receipts: [], label })).toBeNull();
    const attempts = [blocked(C, "claude", 100)];
    const b = activeVelocityBlock({ attempts, receipts: [rc(C, 10_000, 50)], label });
    expect(b).toMatchObject({
      runtime: "Claude",
      amountRaw: "10000",
      reason: "VelocityCapExceeded",
      ts: 100,
    });
    expect(activeVelocityBlock({ attempts, receipts: [rc(X, 10_000, 150)], label })).not.toBeNull();
    expect(activeVelocityBlock({ attempts, receipts: [rc(C, 10_000, 150)], label })).toBeNull();
  });
  it("only the latest block per runtime matters; other reasons never turn it red", () => {
    const attempts = [blocked(C, "claude", 100), blocked(C, "claude", 200)];
    expect(activeVelocityBlock({ attempts, receipts: [rc(C, 1, 150)], label })?.ts).toBe(200);
    const other = [blocked(C, "claude", 100, { reason: "OwnerCapExceeded" })];
    expect(activeVelocityBlock({ attempts: other, receipts: [], label })).toBeNull();
  });
  it("orders by chain time when telemetry wall time differs", () => {
    const a = blocked(C, "claude", 1_000, { ts: 10 }); // wall clock far behind chain (anvil warp)
    expect(activeVelocityBlock({ attempts: [a], receipts: [rc(C, 1, 500)], label })).not.toBeNull();
  });
});

describe("timeline provenance", () => {
  const attempts: PaymentAttempt[] = [
    blocked(C, "claude", 30),
    {
      ...blocked(X, "codex", 40),
      outcome: "failed",
      stage: "broadcast",
      reason: "tx_reverted",
      txHash: tx(77),
    },
    { ...blocked(X, "codex", 35), outcome: "success", stage: "broadcast", reason: undefined, txHash: tx(20) },
  ];
  const t = (explorerUrl: string | null) =>
    buildTimeline({
      receipts: [rc(X, 10_000, 20), rc(C, 10_000, 60), rc(X, 10_000, 70)],
      revocations: [{ session: C, generation: 1n, ts: 65, txHash: tx(99) }],
      attempts,
      label,
      explorerUrl,
      vault: VAULT,
    });
  it("sorted, typed, with sources and real links only", () => {
    const e = t("https://ex.test/");
    expect(e.map((x) => [x.ts, x.type, x.source])).toEqual([
      [20, "payment", "onchain"],
      [30, "attempt", "offchain-telemetry"],
      [40, "attempt", "offchain-telemetry"],
      [60, "payment", "onchain"],
      [60, "annotation", "derived"],
      [65, "revocation", "onchain"],
      [70, "payment", "onchain"],
      [70, "annotation", "derived"],
    ]);
    const sim = e[1];
    expect(sim?.txHash).toBeNull();
    expect(sim?.link).toEqual({
      url: `https://ex.test/address/${VAULT}`,
      label: NO_BROADCAST_LABEL,
      kind: "vault-address",
    });
    expect(e[2]?.link.url).toBe(`https://ex.test/tx/${tx(77)}`); // telemetry-referenced tx, still labelled off-chain
    expect(e[2]?.source).toBe("offchain-telemetry");
    expect(e[5]?.link.url).toBe(`https://ex.test/tx/${tx(99)}`);
    expect(e[4]?.text).toBe("Claude retry succeeded after velocity recovery (30s after the block)");
    expect(e[7]?.text).toBe(
      "Codex session 0x000000…0000c2 made 1 payment after a different session, Claude session 0x000000…0000c1, was revoked",
    );
    // successful telemetry is not duplicated next to the on-chain Receipt
    expect(e.filter((x) => x.txHash === tx(20))).toHaveLength(1);
  });
  it("never invents a URL without an explorer", () => {
    const e = t(null);
    expect(e.every((x) => x.link.url === null)).toBe(true);
    expect(e.find((x) => x.type === "attempt" && !x.txHash)?.link.label).toBe(NO_BROADCAST_LABEL);
  });
});

describe("timeline 'after' semantics", () => {
  it("a payment earlier in the same second as a revocation is not 'after' it", () => {
    const e = buildTimeline({
      receipts: [{ ...rc(C, 10_000, 100), blockNumber: 10n, logIndex: 1 }],
      revocations: [{ session: X, generation: 1n, ts: 100, txHash: tx(5), blockNumber: 11n, logIndex: 0 }],
      attempts: [],
      label,
      explorerUrl: null,
      vault: VAULT,
    });
    expect(e.some((x) => x.type === "annotation")).toBe(false);
    expect(e.map((x) => x.type)).toEqual(["payment", "revocation"]);
  });
  it("same-block receipts do not clear a velocity block recorded at that block's time", () => {
    const a = blocked(C, "claude", 100);
    expect(activeVelocityBlock({ attempts: [a], receipts: [rc(C, 1, 100)], label })).not.toBeNull();
    expect(activeVelocityBlock({ attempts: [a], receipts: [rc(C, 1, 101)], label })).toBeNull();
  });
});

describe("payment attribution after a revocation (exact session keys)", () => {
  const OLD = `0xc05084d4${"0".repeat(26)}9b1af9`;
  const NEW = `0xebe5ce4c${"0".repeat(26)}dac33f`;
  const OTHER = "0x00000000000000000000000000000000000000d3";
  const run = (labels: Record<string, string>, receipts: ReceiptFact[]) =>
    buildTimeline({
      receipts,
      revocations: [{ session: OLD, generation: 1n, ts: 50, txHash: tx(9) }],
      attempts: [],
      label: makeLabeler(labels),
      explorerUrl: null,
      vault: VAULT,
    });
  const notes = (e: ReturnType<typeof run>) => e.filter((x) => x.type === "annotation").map((x) => x.text);
  const three = [rc(NEW, 10_000, 60), rc(NEW, 10_000, 61), rc(NEW, 10_000, 62)];

  it("same agent, different sessions: says a different session paid", () => {
    expect(notes(run({ [OLD]: "Codex", [NEW]: "Codex" }, three))).toEqual([
      "Codex made 3 payments with a different session, 0xebe5ce…dac33f, after its session 0xc05084…9b1af9 was revoked",
    ]);
  });
  it("different agents, different sessions: names both sessions", () => {
    expect(notes(run({ [OLD]: "Claude", [NEW]: "Codex" }, three))).toEqual([
      "Codex session 0xebe5ce…dac33f made 3 payments after a different session, Claude session 0xc05084…9b1af9, was revoked",
    ]);
  });
  it("unknown agent identity: neutral wording, no invented agent", () => {
    expect(notes(run({}, three))).toEqual([
      "Another session, 0xebe5ce…dac33f, made 3 payments after session 0xc05084…9b1af9 was revoked",
    ]);
  });
  it("revoked session with zero spending, unlabelled (the production case)", () => {
    const e = run({ [NEW]: "Codex" }, three);
    expect(notes(e)).toEqual([
      "Codex session 0xebe5ce…dac33f made 3 payments after a different session, 0xc05084…9b1af9, was revoked",
    ]);
    expect(e.find((x) => x.type === "revocation")?.text).toBe(
      "Session 0xc05084…9b1af9 (generation 1) revoked by the Owner",
    );
    expect(e.filter((x) => x.type === "payment").every((x) => x.session === NEW)).toBe(true);
  });
  it("two revocations in one transaction get distinct annotation ids", () => {
    const e = buildTimeline({
      receipts: three,
      revocations: [
        { session: OLD, generation: 1n, ts: 50, txHash: tx(9) },
        { session: OTHER, generation: 1n, ts: 50, txHash: tx(9) },
      ],
      attempts: [],
      label: makeLabeler({}),
      explorerUrl: null,
      vault: VAULT,
    });
    const ids = e.filter((x) => x.type === "annotation").map((x) => x.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
  it("never attributes payments to the revoked session; separate sessions are not merged by agent", () => {
    const e = run({ [OLD]: "Codex", [NEW]: "Codex", [OTHER]: "Codex" }, [...three, rc(OTHER, 1, 63)]);
    const ann = e.filter((x) => x.type === "annotation");
    expect(ann.map((x) => x.session)).toEqual([NEW, OTHER]);
    expect(ann.every((x) => x.session !== OLD)).toBe(true);
    expect(notes(e).every((t) => !/continued paying/.test(t))).toBe(true);
    expect(notes(e)[1]).toContain("1 payment with a different session, 0x000000…0000d3");
  });
});
