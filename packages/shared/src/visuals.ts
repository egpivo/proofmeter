import { attemptTime, type PaymentAttempt } from "./telemetry.js";

/**
 * Pure builders for the dashboard's visual blocks. Every output carries its provenance:
 * "onchain" (vault state/events), "offchain-telemetry" (labelled attempt records), "derived".
 */

export interface ReceiptFact {
  session: string;
  amountRaw: bigint;
  timestamp: number;
  txHash: string;
  requestId: string;
  sessionGeneration: bigint;
  /** Chain position, used to order events within the same second. */
  blockNumber?: bigint;
  logIndex?: number;
}

const lc = (s: string) => s.toLowerCase();
export type Labeler = (address: string) => string;

export function makeLabeler(labels: Record<string, string>): Labeler {
  const m = new Map(Object.entries(labels).map(([k, v]) => [lc(k), v]));
  return (a) => m.get(lc(a)) ?? a;
}

/** Shortened session key, e.g. 0xebe5ce…dac33f (same form as the Dashboard's shortHex). */
export function shortKey(a: string): string {
  return a.length <= 14 ? a : `${a.slice(0, 8)}…${a.slice(-6)}`;
}

/** The recorded agent name of a session, or null. A Labeler returns the address itself when it has none. */
function agentOf(label: Labeler, session: string): string | null {
  const l = label(session);
  return lc(l) === lc(session) ? null : l;
}

// ------------------------------------------------------------------ shared budget bar

export interface BudgetSegment {
  runtime: string;
  sessions: string[];
  amountRaw: string;
  receipts: number;
  generations: string[];
  source: "onchain";
}

export interface BudgetBar {
  ownerCapRaw: string;
  ownerSpentRaw: string;
  /** Sum of all indexed Receipt amounts, across all sessions and session generations. */
  receiptsTotalRaw: string;
  remainingRaw: string;
  segments: BudgetSegment[];
  reconciliation:
    | { status: "reconciled"; source: "derived"; message: string }
    | {
        status: "discrepancy" | "indexing_incomplete";
        source: "derived";
        differenceRaw: string;
        message: string;
      };
}

/**
 * Segments = cumulative verified Receipt spending per runtime (all generations). Reconciled against
 * the vault's ownerSpent; any difference or indexer lag is reported, never hidden.
 */
export function buildBudgetBar(p: {
  ownerCapRaw: bigint;
  ownerSpentRaw: bigint;
  receipts: ReceiptFact[];
  label: Labeler;
  indexedToBlock: bigint | undefined;
  headBlock: bigint;
}): BudgetBar {
  const groups = new Map<string, { sessions: Set<string>; gens: Set<string>; amount: bigint; n: number }>();
  let total = 0n;
  for (const r of p.receipts) {
    const k = p.label(r.session);
    const g = groups.get(k) ?? { sessions: new Set(), gens: new Set(), amount: 0n, n: 0 };
    g.sessions.add(lc(r.session));
    g.gens.add(`${lc(r.session)}#${r.sessionGeneration}`);
    g.amount += r.amountRaw;
    g.n++;
    groups.set(k, g);
    total += r.amountRaw;
  }
  const segments = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([runtime, g]) => ({
      runtime,
      sessions: [...g.sessions],
      amountRaw: g.amount.toString(),
      receipts: g.n,
      generations: [...g.gens],
      source: "onchain" as const,
    }));
  const remaining = p.ownerCapRaw > p.ownerSpentRaw ? p.ownerCapRaw - p.ownerSpentRaw : 0n;
  const diff = p.ownerSpentRaw - total;
  let reconciliation: BudgetBar["reconciliation"];
  const lagging = p.indexedToBlock === undefined || p.indexedToBlock < p.headBlock;
  const lag =
    p.indexedToBlock === undefined
      ? "The indexer has no checkpoint yet"
      : `The indexer is ${p.headBlock - p.indexedToBlock} blocks behind the chain head`;
  // A zero difference is reconciled even while the indexer catches up: ownerSpent is read at the head,
  // so every spent unit already has an indexed Receipt. Lag only explains a non-zero difference, and a
  // non-zero difference with no lag is a real discrepancy. No lag threshold is needed.
  if (diff === 0n)
    reconciliation = {
      status: "reconciled",
      source: "derived",
      message: lagging
        ? `Sum of indexed Receipts equals on-chain ownerSpent. ${lag} (normal sync).`
        : "Sum of indexed Receipts equals on-chain ownerSpent.",
    };
  // Lag can only hide Receipts (diff > 0). More indexed Receipts than ownerSpent is always a discrepancy.
  else if (lagging && diff > 0n)
    reconciliation = {
      status: "indexing_incomplete",
      source: "derived",
      differenceRaw: diff.toString(),
      message: `On-chain ownerSpent differs from the sum of indexed Receipts by ${diff} raw units. ${lag}, so some Receipts may not be indexed yet.`,
    };
  else
    reconciliation = {
      status: "discrepancy",
      source: "derived",
      differenceRaw: diff.toString(),
      message: `On-chain ownerSpent differs from the sum of indexed Receipts by ${diff} raw units.`,
    };
  return {
    ownerCapRaw: p.ownerCapRaw.toString(),
    ownerSpentRaw: p.ownerSpentRaw.toString(),
    receiptsTotalRaw: total.toString(),
    remainingRaw: remaining.toString(),
    segments,
    reconciliation,
  };
}

// ------------------------------------------------------------------ velocity gauge state

export interface ActiveVelocityBlock {
  runtime: string;
  session: string;
  ts: number;
  amountRaw: string | null;
  reason: string;
  stage: string;
  source: "offchain-telemetry";
}

/**
 * Red when the latest VelocityCapExceeded block of some runtime is unresolved, i.e. that runtime has
 * no on-chain Receipt after the block. Cleared by a later successful payment by that runtime.
 * The blocked attempt itself stays in the timeline.
 */
export function activeVelocityBlock(p: {
  attempts: PaymentAttempt[];
  receipts: ReceiptFact[];
  label: Labeler;
}): ActiveVelocityBlock | null {
  const latestBlockBySession = new Map<string, PaymentAttempt>();
  for (const a of p.attempts)
    if (a.outcome === "blocked" && a.reason === "VelocityCapExceeded") {
      const prev = latestBlockBySession.get(lc(a.session));
      if (!prev || attemptTime(a) >= attemptTime(prev)) latestBlockBySession.set(lc(a.session), a);
    }
  const unresolved = [...latestBlockBySession.values()].filter(
    (a) => !p.receipts.some((r) => lc(r.session) === lc(a.session) && r.timestamp > attemptTime(a)),
  );
  const a = unresolved.sort((x, y) => attemptTime(y) - attemptTime(x))[0];
  if (!a) return null;
  return {
    runtime: p.label(a.session) !== a.session ? p.label(a.session) : a.runtime,
    session: a.session,
    ts: attemptTime(a),
    amountRaw: a.amountRaw ?? null,
    reason: a.reason ?? "VelocityCapExceeded",
    stage: a.stage,
    source: "offchain-telemetry",
  };
}

// ------------------------------------------------------------------ timeline

export type TimelineSource = "onchain" | "offchain-telemetry" | "derived";

export interface TimelineLink {
  url: string | null;
  label: string;
  kind: "transaction" | "vault-address" | "none";
}

export interface TimelineEntry {
  id: string;
  ts: number;
  source: TimelineSource;
  type: "payment" | "revocation" | "attempt" | "annotation";
  runtime: string;
  session: string | null;
  outcome: "success" | "revoked" | "blocked" | "failed" | "pending" | "note";
  amountRaw: string | null;
  reason: string | null;
  text: string;
  txHash: string | null;
  link: TimelineLink;
}

export const NO_BROADCAST_LABEL = "No transaction broadcast — off-chain simulation";

export function buildTimeline(p: {
  receipts: ReceiptFact[];
  revocations: Array<{
    session: string;
    generation: bigint;
    ts: number;
    txHash: string;
    blockNumber?: bigint;
    logIndex?: number;
  }>;
  attempts: PaymentAttempt[];
  label: Labeler;
  explorerUrl: string | null;
  vault: string;
}): TimelineEntry[] {
  const ex = p.explorerUrl ? p.explorerUrl.replace(/\/$/, "") : null;
  const txLink = (h: string): TimelineLink => ({
    url: ex ? `${ex}/tx/${h}` : null,
    label: "View transaction",
    kind: "transaction",
  });
  const rtName = (a: PaymentAttempt) => (p.label(a.session) !== a.session ? p.label(a.session) : a.runtime);
  const out: TimelineEntry[] = [];
  const pos = new Map<string, [bigint, number]>();

  for (const r of p.receipts) {
    const id = `receipt:${lc(r.txHash)}:${lc(r.requestId)}`;
    if (r.blockNumber !== undefined) pos.set(id, [r.blockNumber, r.logIndex ?? 0]);
    out.push({
      id,
      ts: r.timestamp,
      source: "onchain",
      type: "payment",
      runtime: p.label(r.session),
      session: r.session,
      outcome: "success",
      amountRaw: r.amountRaw.toString(),
      reason: null,
      text: `${p.label(r.session)} paid ${r.amountRaw} raw (Receipt)`,
      txHash: r.txHash,
      link: txLink(r.txHash),
    });
  }
  for (const v of p.revocations) {
    const id = `revoke:${lc(v.txHash)}:${lc(v.session)}`;
    if (v.blockNumber !== undefined) pos.set(id, [v.blockNumber, v.logIndex ?? 0]);
    out.push({
      id,
      ts: v.ts,
      source: "onchain",
      type: "revocation",
      runtime: p.label(v.session),
      session: v.session,
      outcome: "revoked",
      amountRaw: null,
      reason: null,
      text: `${agentOf(p.label, v.session) ? `${agentOf(p.label, v.session)} session` : "Session"} ${shortKey(v.session)} (generation ${v.generation}) revoked by the Owner`,
      txHash: v.txHash,
      link: txLink(v.txHash),
    });
  }
  // Telemetry: only non-success attempts. Successful payments are already shown from the chain,
  // so they are not duplicated from telemetry.
  p.attempts
    .filter((a) => a.outcome !== "success")
    .forEach((a, i) => {
      const hasTx = !!a.txHash;
      out.push({
        id: `attempt:${attemptTime(a)}:${i}:${lc(a.session)}`,
        ts: attemptTime(a),
        source: "offchain-telemetry",
        type: "attempt",
        runtime: rtName(a),
        session: a.session,
        outcome: a.outcome === "blocked" ? "blocked" : a.outcome === "pending" ? "pending" : "failed",
        amountRaw: a.amountRaw ?? null,
        reason: a.reason ?? null,
        text: `${rtName(a)} attempt ${a.outcome} at ${a.stage}${a.reason ? `: ${a.reason}` : ""} (off-chain telemetry)`,
        txHash: hasTx ? (a.txHash ?? null) : null,
        link: hasTx
          ? { ...txLink(a.txHash as string), label: "Transaction referenced by telemetry" }
          : { url: ex ? `${ex}/address/${p.vault}` : null, label: NO_BROADCAST_LABEL, kind: "vault-address" },
      });
    });

  // Derived annotations. "After" uses chain position (block, log index) when known, else a later second.
  const isAfter = (
    r: { timestamp: number; blockNumber?: bigint; logIndex?: number },
    v: { ts: number; blockNumber?: bigint; logIndex?: number },
  ) => {
    if (r.blockNumber !== undefined && v.blockNumber !== undefined)
      return r.blockNumber === v.blockNumber
        ? (r.logIndex ?? 0) > (v.logIndex ?? 0)
        : r.blockNumber > v.blockNumber;
    return r.timestamp > v.ts;
  };
  const sortedReceipts = [...p.receipts].sort((a, b) => a.timestamp - b.timestamp);
  // Payments after a revocation are attributed to the exact session key on each Receipt: never to the
  // revoked session, and never merged by agent name. Agent names come only from the recorded labels.
  for (const v of p.revocations) {
    const after = sortedReceipts.filter((r) => lc(r.session) !== lc(v.session) && isAfter(r, v));
    const bySession = new Map<string, ReceiptFact[]>();
    for (const r of after) bySession.set(lc(r.session), [...(bySession.get(lc(r.session)) ?? []), r]);
    const revokedAgent = agentOf(p.label, v.session);
    const revoked = shortKey(v.session);
    for (const rs of bySession.values()) {
      const first = rs[0];
      if (!first) continue;
      const pays = `${rs.length} payment${rs.length === 1 ? "" : "s"}`;
      const payerAgent = agentOf(p.label, first.session);
      const payer = shortKey(first.session);
      const text =
        payerAgent && payerAgent === revokedAgent
          ? `${payerAgent} made ${pays} with a different session, ${payer}, after its session ${revoked} was revoked`
          : payerAgent
            ? `${payerAgent} session ${payer} made ${pays} after a different session, ${revokedAgent ? `${revokedAgent} session ` : ""}${revoked}, was revoked`
            : `Another session, ${payer}, made ${pays} after session ${revoked} was revoked`;
      out.push({
        id: `derived:continued:${lc(v.txHash)}:${lc(v.session)}:${lc(first.session)}`,
        ts: first.timestamp,
        source: "derived",
        type: "annotation",
        runtime: payerAgent ?? first.session,
        session: first.session,
        outcome: "note",
        amountRaw: null,
        reason: null,
        text,
        txHash: null,
        link: { url: null, label: "", kind: "none" },
      });
    }
  }
  for (const a of p.attempts)
    if (a.outcome === "blocked" && a.reason === "VelocityCapExceeded") {
      const retry = sortedReceipts.find(
        (r) => lc(r.session) === lc(a.session) && r.timestamp > attemptTime(a),
      );
      if (retry)
        out.push({
          id: `derived:recovered:${attemptTime(a)}:${lc(a.session)}`,
          ts: retry.timestamp,
          source: "derived",
          type: "annotation",
          runtime: rtName(a),
          session: a.session,
          outcome: "note",
          amountRaw: null,
          reason: null,
          text: `${rtName(a)} retry succeeded after velocity recovery (${retry.timestamp - attemptTime(a)}s after the block)`,
          txHash: null,
          link: { url: null, label: "", kind: "none" },
        });
    }

  const rank: Record<TimelineEntry["type"], number> = {
    payment: 0,
    revocation: 1,
    attempt: 2,
    annotation: 3,
  };
  const chainOrder = (x: TimelineEntry, y: TimelineEntry) => {
    const a = pos.get(x.id);
    const b = pos.get(y.id);
    if (!a || !b) return 0;
    return a[0] === b[0] ? a[1] - b[1] : a[0] < b[0] ? -1 : 1;
  };
  return out.sort(
    (x, y) => x.ts - y.ts || chainOrder(x, y) || rank[x.type] - rank[y.type] || x.id.localeCompare(y.id),
  );
}
