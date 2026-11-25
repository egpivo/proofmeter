import type { SummaryConfig, SummaryItem } from "./summaries.js";

/** JSON contracts between the ops API and the Owner Dashboard. Amounts are raw decimal strings. */
export interface OpsNetwork {
  name: string;
  chainId: number;
  vault: string;
  registry: string;
  token: string;
  tokenDecimals: number;
  explorerUrl: string | null;
  owner: string;
}

export interface OpsOverview {
  network: OpsNetwork;
  onchain: {
    readAtBlock: string;
    vaultBalanceRaw: string;
    ownerCapRaw: string;
    ownerSpentRaw: string;
    ownerRemainingRaw: string;
    accumulatorRaw: string;
    velocityCapRaw: string;
    halfLifeSeconds: number;
  };
  derived: {
    /** Sum of Receipt amounts in the last 10 minutes / last 60 minutes (indexed, on-chain). */
    spentLast10mRaw: string;
    spentLast60mRaw: string;
    receiptsLast60m: number;
  };
  indexer: {
    checkpointBlock: string | null;
    /** "stale": the checkpoint block was reorganised away; the index stopped and needs a rebuild. */
    status: "ok" | "stale";
    statusReason: string | null;
  };
}

export interface OpsSession {
  label: string;
  address: string;
  generation: string;
  perTxCapRaw: string;
  sessionCapRaw: string;
  spentRaw: string;
  remainingRaw: string;
  remainingPct: number;
  expiry: number;
  status: "active" | "revoked" | "expired";
}

export interface OpsReceipt {
  requestId: string;
  session: string;
  runtime: string;
  serviceId: string;
  serviceLabel: string | null;
  amountRaw: string;
  timestamp: number;
  txHash: string;
  blockNumber: string;
  explorerUrl: string | null;
  /** "verified": vault Receipt + matching token Transfer in the same tx; "mismatch" otherwise. */
  verification: "verified" | "mismatch";
}

export interface OpsSummaries {
  generatedAt: number;
  rules: SummaryConfig;
  items: SummaryItem[];
}

export interface OpsVelocity {
  source: "onchain";
  accumulatorRaw: string;
  velocityCapRaw: string;
  halfLifeSec: number;
  utilizationPct: number;
  projection: {
    source: "derived";
    label: string;
    points: Array<{ tSec: number; accumulatorRaw: number }>;
  };
  status: "ok" | "blocked";
  activeBlock: import("./visuals.js").ActiveVelocityBlock | null;
}

export interface OpsVisuals {
  readAtBlock: string;
  budget: import("./visuals.js").BudgetBar;
  velocity: OpsVelocity;
}

export interface OpsTimeline {
  generatedAt: number;
  vault: string;
  entries: import("./visuals.js").TimelineEntry[];
}
