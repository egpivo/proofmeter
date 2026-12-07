/**
 * Dev-only fixture data for the preview harness (preview.html). Every value here is FAKE and local: no chain,
 * no Auth0, no Tenant API. It exists so the Dashboard's states can be reviewed and screenshotted. It is not
 * part of the production build (vite builds index.html only).
 */
import type {
  OpsOverview,
  OpsReceipt,
  OpsSession,
  OpsSummaries,
  OpsTimeline,
  OpsVisuals,
} from "@proofmeter/shared";
import { DEMO_SERVICE_ID, DEMO_SERVICE_LABEL } from "@proofmeter/shared";

export const VAULT = "0x7a3F9c2E41b8D06e5C9a1f4B2d8E3c70A6b51F92";
export const OWNER = "0x4C1e8a9B27fD03E6a5c8B91d7F2e04A3b6C9D158";
export const CODEX = "0x91aB3c5D7e0F2a4B6c8D0e1F3a5B7c9D1e2F4a60";
export const CLAUDE = "0x2Fd4A6b8C0e1F3a5B7c9D1e3F5a7B9c1D3e5F7a9";
export const OLD_CODEX = "0x5E6f7A8b9C0d1E2f3A4b5C6d7E8f9A0b1C2d3E4f";
const EXPLORER = "https://explorer-test.qday.info";
const NOW = Math.floor(Date.UTC(2026, 11, 7, 9, 30) / 1000);
const tx = (n: number) => `0x${n.toString(16).padStart(4, "0")}${"9e".repeat(30)}`;
const rid = (n: number) => `0x${n.toString(16).padStart(4, "0")}${"c1".repeat(30)}`;

export const overview: OpsOverview = {
  network: {
    name: "QDay Aevum testnet",
    chainId: 44005,
    vault: VAULT,
    registry: "0x30a000e602a501AF028249F928a43C5ecBE04EB7",
    token: "0x456569838f1d43009A91ebA4263147Afd7233483",
    tokenDecimals: 6,
    explorerUrl: EXPLORER,
    owner: OWNER,
  },
  onchain: {
    readAtBlock: "1284117",
    vaultBalanceRaw: "70000",
    ownerCapRaw: "100000",
    ownerSpentRaw: "30000",
    ownerRemainingRaw: "70000",
    accumulatorRaw: "8400",
    velocityCapRaw: "30000",
    halfLifeSeconds: 120,
  },
  derived: { spentLast10mRaw: "10000", spentLast60mRaw: "30000", receiptsLast60m: 3 },
  indexer: { checkpointBlock: "1284111", status: "ok", statusReason: null },
};

export const sessions: OpsSession[] = [
  {
    label: "codex",
    address: CODEX,
    generation: "1",
    perTxCapRaw: "10000",
    sessionCapRaw: "50000",
    spentRaw: "20000",
    remainingRaw: "30000",
    remainingPct: 60,
    expiry: NOW + 21 * 86_400,
    status: "active",
  },
  {
    label: "claude",
    address: CLAUDE,
    generation: "1",
    perTxCapRaw: "10000",
    sessionCapRaw: "20000",
    spentRaw: "10000",
    remainingRaw: "10000",
    remainingPct: 50,
    expiry: NOW + 6 * 86_400,
    status: "active",
  },
  {
    label: "codex (previous)",
    address: OLD_CODEX,
    generation: "1",
    perTxCapRaw: "5000",
    sessionCapRaw: "10000",
    spentRaw: "0",
    remainingRaw: "10000",
    remainingPct: 100,
    expiry: NOW + 2 * 86_400,
    status: "revoked",
  },
];

const receipt = (n: number, runtime: string, session: string, amount: string, ago: number): OpsReceipt => ({
  requestId: rid(n),
  session,
  runtime,
  serviceId: DEMO_SERVICE_ID,
  serviceLabel: DEMO_SERVICE_LABEL,
  amountRaw: amount,
  timestamp: NOW - ago,
  txHash: tx(n),
  blockNumber: String(1284100 - n),
  explorerUrl: `${EXPLORER}/tx/${tx(n)}`,
  verification: "verified",
});
export const receipts: OpsReceipt[] = [
  receipt(3, "claude", CLAUDE, "10000", 240),
  receipt(2, "codex", CODEX, "10000", 1_900),
  receipt(1, "codex", CODEX, "10000", 3_100),
];

export const summaries: OpsSummaries = {
  generatedAt: NOW,
  rules: {
    windowSec: 600,
    baselineSec: 3600,
    minBaselineObservations: 3,
    rateMultiplierThreshold: 3,
    lowBudgetPct: 20,
    attemptWindowSec: 3600,
  },
  items: [
    {
      kind: "exception",
      source: "onchain",
      code: "low_session_budget",
      subject: CLAUDE,
      text: "claude session has 50% of its session cap left (10000 of 20000 raw).",
    },
    {
      kind: "summary",
      source: "onchain",
      code: "spend_window",
      text: "3 verified payments (0.030000 tUSD8) in the last 60 minutes.",
    },
    {
      kind: "summary",
      source: "derived",
      code: "baseline",
      text: "Not enough baseline receipts for a rate comparison yet.",
    },
  ],
};

export const visuals: OpsVisuals = {
  readAtBlock: "1284117",
  budget: {
    ownerCapRaw: "100000",
    ownerSpentRaw: "30000",
    receiptsTotalRaw: "30000",
    remainingRaw: "70000",
    segments: [
      {
        runtime: "codex",
        sessions: [CODEX],
        amountRaw: "20000",
        receipts: 2,
        generations: ["1"],
        source: "onchain",
      },
      {
        runtime: "claude",
        sessions: [CLAUDE],
        amountRaw: "10000",
        receipts: 1,
        generations: ["1"],
        source: "onchain",
      },
    ],
    reconciliation: {
      status: "reconciled",
      source: "derived",
      message: "Indexed receipts equal the vault's ownerSpent.",
    },
  },
  velocity: {
    source: "onchain",
    accumulatorRaw: "8400",
    velocityCapRaw: "30000",
    halfLifeSec: 120,
    utilizationPct: 28,
    projection: {
      source: "derived",
      label: "Decays to near zero in about 8 minutes without new payments",
      points: [0, 60, 120, 240, 480].map((t) => ({ tSec: t, accumulatorRaw: 8400 * 0.5 ** (t / 120) })),
    },
    status: "ok",
    activeBlock: null,
  },
};

export const timeline: OpsTimeline = {
  generatedAt: NOW,
  vault: VAULT,
  entries: [
    {
      id: "r1",
      ts: NOW - 3_100,
      source: "onchain",
      type: "payment",
      runtime: "codex",
      session: CODEX,
      outcome: "success",
      amountRaw: "10000",
      reason: null,
      text: "",
      txHash: tx(1),
      link: { url: `${EXPLORER}/tx/${tx(1)}`, label: "transaction", kind: "transaction" },
    },
    {
      id: "rv",
      ts: NOW - 2_500,
      source: "onchain",
      type: "revocation",
      runtime: "codex (previous)",
      session: OLD_CODEX,
      outcome: "revoked",
      amountRaw: null,
      reason: null,
      text: "",
      txHash: tx(9),
      link: { url: `${EXPLORER}/tx/${tx(9)}`, label: "transaction", kind: "transaction" },
    },
    {
      id: "r2",
      ts: NOW - 1_900,
      source: "onchain",
      type: "payment",
      runtime: "codex",
      session: CODEX,
      outcome: "success",
      amountRaw: "10000",
      reason: null,
      text: "",
      txHash: tx(2),
      link: { url: `${EXPLORER}/tx/${tx(2)}`, label: "transaction", kind: "transaction" },
    },
    {
      id: "r3",
      ts: NOW - 240,
      source: "onchain",
      type: "payment",
      runtime: "claude",
      session: CLAUDE,
      outcome: "success",
      amountRaw: "10000",
      reason: null,
      text: "",
      txHash: tx(3),
      link: { url: `${EXPLORER}/tx/${tx(3)}`, label: "transaction", kind: "transaction" },
    },
  ],
};

/** Answers the Dashboard's read-only /ops calls from the fixtures above. */
export function installOpsFetch() {
  const routes: Record<string, unknown> = {
    "/ops/overview": overview,
    "/ops/sessions": { sessions },
    "/ops/receipts": { receipts },
    "/ops/summaries": summaries,
    "/ops/visuals": visuals,
    "/ops/timeline": timeline,
  };
  const real = window.fetch.bind(window);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path in routes) return Response.json(routes[path]);
    return real(input, init);
  }) as typeof fetch;
}
