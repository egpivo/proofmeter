import {
  activeVelocityBlock,
  buildBudgetBar,
  buildSummaries,
  buildTimeline,
  DEFAULT_SUMMARY_CONFIG,
  DEMO_SERVICE_ID,
  DEMO_SERVICE_LABEL,
  decayProjection,
  explorerTxUrl,
  makeLabeler,
  type NetworkConfig,
  type OpsOverview,
  type OpsReceipt,
  type OpsSession,
  type OpsSummaries,
  type OpsTimeline,
  type OpsVisuals,
  type PaymentAttempt,
  policyVaultAbi,
  type ReceiptFact,
  type SummaryConfig,
  sessionRemainingPct,
} from "@proofmeter/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { type Address, erc20Abi, type Hex, type PublicClient } from "viem";
import type { EventIndexer } from "./indexer.js";

export interface OpsApiOptions {
  cfg: NetworkConfig;
  publicClient: PublicClient;
  indexer: EventIndexer;
  /** Off-chain payment-attempt telemetry source (labelled as such in every response). */
  attempts: () => PaymentAttempt[];
  /** Public session address -> runtime label, e.g. { "0xabc…": "Claude" }. */
  labels: Record<string, string>;
  summaryConfig?: SummaryConfig;
  /** Clock for time-window summaries. Defaults to wall time; local anvil demos with time warps use chain time. */
  now?: () => number | Promise<number>;
  logger?: boolean;
}

/** Read-only aggregation API for the Owner Dashboard. Never returns raw logs. */
export function buildOpsApi(o: OpsApiOptions): FastifyInstance {
  const app = Fastify({ logger: o.logger ?? false });
  const v = { address: o.cfg.vault, abi: policyVaultAbi } as const;
  const now = async () => (o.now ? await o.now() : Math.floor(Date.now() / 1000));
  const labeler = makeLabeler(o.labels);
  const facts = (): ReceiptFact[] =>
    o.indexer.receipts(100_000).map((r) => ({
      session: r.session,
      amountRaw: r.amountRaw,
      timestamp: r.timestamp,
      txHash: r.txHash,
      requestId: r.requestId,
      sessionGeneration: r.sessionGeneration,
      blockNumber: r.blockNumber,
      logIndex: r.logIndex,
    }));
  const label = (addr: string) =>
    Object.entries(o.labels).find(([k]) => k.toLowerCase() === addr.toLowerCase())?.[1] ?? addr;
  const scfg = o.summaryConfig ?? DEFAULT_SUMMARY_CONFIG;

  async function sessions(): Promise<OpsSession[]> {
    const keys = [
      ...new Set(o.indexer.events("SessionCreated").map((e) => String(e.args.key).toLowerCase())),
    ] as Address[];
    const block = await o.publicClient.getBlock();
    const out: OpsSession[] = [];
    for (const key of keys) {
      const s = await o.publicClient.readContract({ ...v, functionName: "getSession", args: [key] });
      const rem = s.sessionCap > s.spent ? s.sessionCap - s.spent : 0n;
      out.push({
        label: label(key),
        address: key,
        generation: s.generation.toString(),
        perTxCapRaw: s.perTxCap.toString(),
        sessionCapRaw: s.sessionCap.toString(),
        spentRaw: s.spent.toString(),
        remainingRaw: rem.toString(),
        remainingPct: sessionRemainingPct(s),
        expiry: Number(s.expiry),
        status: s.revoked ? "revoked" : BigInt(block.timestamp) >= BigInt(s.expiry) ? "expired" : "active",
      });
    }
    return out;
  }

  app.get("/ops/health", async () => ({ ok: true }));

  app.get("/ops/overview", async (): Promise<OpsOverview> => {
    const [owner, balance, cap, spent, acc, vcap, hl, block] = await Promise.all([
      o.publicClient.readContract({ ...v, functionName: "owner" }),
      o.publicClient.readContract({
        address: o.cfg.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [o.cfg.vault],
      }),
      o.publicClient.readContract({ ...v, functionName: "ownerCap" }),
      o.publicClient.readContract({ ...v, functionName: "ownerSpent" }),
      o.publicClient.readContract({ ...v, functionName: "currentAccumulator" }),
      o.publicClient.readContract({ ...v, functionName: "baseVelocityCap" }),
      o.publicClient.readContract({ ...v, functionName: "halfLife" }),
      o.publicClient.getBlockNumber({ cacheTime: 0 }),
    ]);
    const t = await now();
    const rs = o.indexer.receipts();
    const sum = (since: number) =>
      rs.filter((r) => r.timestamp >= since && r.timestamp < t).reduce((a, r) => a + r.amountRaw, 0n);
    const cp = o.indexer.checkpoint();
    return {
      network: {
        name: o.cfg.name,
        chainId: o.cfg.chainId,
        vault: o.cfg.vault,
        registry: o.cfg.registry,
        token: o.cfg.token,
        tokenDecimals: o.cfg.tokenDecimals,
        explorerUrl: o.cfg.explorerUrl ?? null,
        owner,
      },
      onchain: {
        readAtBlock: block.toString(),
        vaultBalanceRaw: balance.toString(),
        ownerCapRaw: cap.toString(),
        ownerSpentRaw: spent.toString(),
        ownerRemainingRaw: (cap > spent ? cap - spent : 0n).toString(),
        accumulatorRaw: (acc / 10n ** 18n).toString(),
        velocityCapRaw: vcap.toString(),
        halfLifeSeconds: Number(hl),
      },
      derived: {
        spentLast10mRaw: sum(t - 600).toString(),
        spentLast60mRaw: sum(t - 3600).toString(),
        receiptsLast60m: rs.filter((r) => r.timestamp >= t - 3600 && r.timestamp < t).length,
      },
      indexer: {
        checkpointBlock: cp === undefined ? null : cp.toString(),
        status: o.indexer.status().status,
        statusReason: o.indexer.status().reason,
      },
    };
  });

  app.get("/ops/sessions", async () => ({ source: "onchain", sessions: await sessions() }));

  app.get<{ Querystring: { limit?: string } }>("/ops/receipts", async (req) => {
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 500);
    const receipts: OpsReceipt[] = o.indexer.receipts(limit).map((r) => ({
      requestId: r.requestId,
      session: r.session,
      runtime: label(r.session),
      serviceId: r.serviceId,
      serviceLabel: r.serviceId.toLowerCase() === DEMO_SERVICE_ID.toLowerCase() ? DEMO_SERVICE_LABEL : null,
      amountRaw: r.amountRaw.toString(),
      timestamp: r.timestamp,
      txHash: r.txHash,
      blockNumber: r.blockNumber.toString(),
      explorerUrl: explorerTxUrl(o.cfg, r.txHash as Hex) ?? null,
      verification: r.transferMatched ? "verified" : "mismatch",
    }));
    return { source: "onchain (indexed vault Receipt events)", receipts };
  });

  app.get("/ops/summaries", async (): Promise<OpsSummaries> => {
    const [ss, cap, spent] = await Promise.all([
      sessions(),
      o.publicClient.readContract({ ...v, functionName: "ownerCap" }),
      o.publicClient.readContract({ ...v, functionName: "ownerSpent" }),
    ]);
    const t = await now();
    const items = buildSummaries(
      {
        now: t,
        sessions: ss.map((s) => ({
          label: s.label,
          address: s.address,
          sessionCap: BigInt(s.sessionCapRaw),
          spent: BigInt(s.spentRaw),
          revoked: s.status === "revoked",
          expiry: s.expiry,
        })),
        receipts: o.indexer.receipts(10_000).map((r) => ({
          session: r.session,
          amountRaw: r.amountRaw,
          timestamp: r.timestamp,
        })),
        attempts: o.attempts(),
        revocations: o.indexer
          .events("SessionKeyRevoked")
          .map((e) => ({ session: String(e.args.key), timestamp: e.blockTimestamp })),
        ownerCap: cap,
        ownerSpent: spent,
      },
      scfg,
    );
    return { generatedAt: t, rules: { ...scfg }, items };
  });

  app.get("/ops/visuals", async (): Promise<OpsVisuals> => {
    const [cap, spent, acc, vcap, hl, head] = await Promise.all([
      o.publicClient.readContract({ ...v, functionName: "ownerCap" }),
      o.publicClient.readContract({ ...v, functionName: "ownerSpent" }),
      o.publicClient.readContract({ ...v, functionName: "currentAccumulator" }),
      o.publicClient.readContract({ ...v, functionName: "baseVelocityCap" }),
      o.publicClient.readContract({ ...v, functionName: "halfLife" }),
      o.publicClient.getBlockNumber({ cacheTime: 0 }),
    ]);
    const receipts = facts();
    const block = activeVelocityBlock({ attempts: o.attempts(), receipts, label: labeler });
    const accRaw = acc / 10n ** 18n;
    return {
      readAtBlock: head.toString(),
      budget: buildBudgetBar({
        ownerCapRaw: cap,
        ownerSpentRaw: spent,
        receipts,
        label: labeler,
        indexedToBlock: o.indexer.checkpoint(),
        headBlock: head,
      }),
      velocity: {
        source: "onchain",
        accumulatorRaw: accRaw.toString(),
        velocityCapRaw: vcap.toString(),
        halfLifeSec: Number(hl),
        utilizationPct: vcap === 0n ? 0 : Math.min(100, Number((accRaw * 10_000n) / vcap) / 100),
        projection: {
          source: "derived",
          label: "Derived projection assuming no new payments (not historical observations)",
          points: decayProjection(acc, Number(hl)),
        },
        status: block ? "blocked" : "ok",
        activeBlock: block,
      },
    };
  });

  app.get("/ops/timeline", async (): Promise<OpsTimeline> => {
    const entries = buildTimeline({
      receipts: facts(),
      revocations: o.indexer.events("SessionKeyRevoked").map((e) => ({
        session: String(e.args.key),
        generation: BigInt(e.args.generation as bigint),
        ts: e.blockTimestamp,
        txHash: e.txHash,
        blockNumber: e.blockNumber,
        logIndex: e.logIndex,
      })),
      attempts: o.attempts(),
      label: labeler,
      explorerUrl: o.cfg.explorerUrl ?? null,
      vault: o.cfg.vault,
    });
    return { generatedAt: await now(), vault: o.cfg.vault, entries };
  });

  return app;
}
