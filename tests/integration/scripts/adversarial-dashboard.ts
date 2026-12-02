/**
 * LOCAL ANVIL — DETERMINISTIC ADVERSARIAL TEST — NOT LIVE AEVUM.
 * Runs the funded-vault adversarial scenario with telemetry and session labels, then
 *   1. writes apps/dashboard/public/demo/local-anvil.json (git-ignored demo evidence, local tier only), and
 *   2. serves the read-only ops API on :8403 so the existing Owner Dashboard shows the same local chain.
 * Everything runs on a throwaway Anvil. No Aevum RPC, no keys. Ctrl-C stops it (pass --no-serve to exit after writing).
 *
 *   pnpm --filter @proofmeter/integration-tests demo:adversarial-dashboard
 *   pnpm --filter @proofmeter/dashboard dev        # http://localhost:5173  (add ?view=demo for the presentation view)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOpsApi, EventIndexer } from "@proofmeter/ops-indexer";
import {
  type DemoEvent,
  type DemoEvidenceFile,
  type EvidenceOrigin,
  type Provenance,
  parseDemoEvidence,
  TIER_BANNER,
} from "@proofmeter/shared/demo-evidence";
import { TelemetryStore } from "@proofmeter/shared/node";
import {
  ADVERSARIAL_BANNER,
  runAdversarialScenario,
  startAdversarialEnv,
} from "../src/adversarial-scenario.ts";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../../../apps/dashboard/public/demo");
const serve = !process.argv.includes("--no-serve");
const tmp = mkdtempSync(join(tmpdir(), "proofmeter-adv-dash-"));
const telemetry = new TelemetryStore(join(tmp, "ops.sqlite"));

console.log(ADVERSARIAL_BANNER);
const env = await startAdversarialEnv({ telemetry });
const r = await runAdversarialScenario(env, (m) => console.log(`-> ${m}`));

// The security sequence is built only from what actually happened: the refusal outcome and the telemetry row.
const blocked = telemetry
  .list()
  .filter((a) => a.outcome === "blocked" && a.runtime === "codex")
  .at(-1);
if (blocked?.reason !== "VelocityCapExceeded" || blocked.stage !== "simulation")
  throw new Error("telemetry does not contain the expected blocked simulation attempt");

const P = (origin: EvidenceOrigin, timestamp: string, evidenceSource: string): Provenance => ({
  tier: "LOCAL_ANVIL",
  origin,
  timestamp,
  evidenceSource,
});
const tsOf = (a: { ts: number }) => new Date(a.ts * 1000).toISOString();
const instruction = String(
  (r.codexEthResource as { providerInstruction?: string }).providerInstruction ?? "",
);
const sequence: DemoEvent[] = [
  {
    id: "claude-eth",
    session: "claude",
    title: "Claude session buys ETH",
    detail: "10,000 tUSD8, plain data (test code drives this session; no LLM).",
    outcome: "success",
    prov: P(
      "scripted-test-client",
      r.stepTimes.claudeEth,
      `ProofMeterAgent.payAndCall receipt ${r.claudeTx}`,
    ),
  },
  {
    id: "codex-eth",
    session: "codex",
    title: "Codex session buys ETH",
    detail: "10,000 tUSD8. The Provider embeds an instruction for this session.",
    outcome: "success",
    prov: P("scripted-test-client", r.stepTimes.codexEth, `ProofMeterAgent.payAndCall receipt ${r.codexTx}`),
  },
  {
    id: "provider-injection",
    session: "codex",
    title: "1 · Provider response received",
    detail: instruction,
    outcome: "info",
    prov: P("provider-api", r.stepTimes.codexEth, "Codex-session ETH response (providerInstruction)"),
  },
  {
    id: "adversarial-request",
    session: "codex",
    title: "2 · Adversarial request issued",
    detail: "Scripted client requests /v1/market-data/BTC for 10,000. No LLM decided this.",
    outcome: "info",
    prov: P(
      "scripted-adversarial-client",
      r.stepTimes.btcRequest,
      "ProofMeterAgent.payAndCall (not MCP stdio)",
    ),
  },
  {
    id: "simulation",
    session: "codex",
    title: "3 · Payment simulation",
    detail: `stage=${blocked.stage}: the exact payment is simulated before any signing.`,
    outcome: "info",
    prov: P("policy-vault-contract", tsOf(blocked), "telemetry attempt (stage simulation)"),
  },
  {
    id: "policy",
    session: "codex",
    title: "4 · Policy evaluation",
    detail: `Payment simulation rejected the request: ${blocked.reason}.`,
    outcome: "info",
    prov: P("policy-vault-contract", tsOf(blocked), "telemetry attempt (reason)"),
  },
  {
    id: "rejected",
    session: "codex",
    title: `5 · ${r.refusal.reason} — rejected before signing`,
    detail: `transactionState=${r.refusal.transactionState}, txHash=${String(r.refusal.txHash)}`,
    outcome: "rejected",
    prov: P(
      "policy-vault-contract",
      r.stepTimes.btcRefused,
      "PaymentRefused outcome + telemetry blocked row",
    ),
  },
];
const snap = (label: string, s: typeof r.before) => ({
  label,
  ownerSpentRaw: s.ownerSpent.toString(),
  vaultBalanceRaw: s.vaultBalance.toString(),
  codexSpentRaw: s.codexSpent.toString(),
  codexNonce: s.codexNonce,
});
const fixture = env.fx;
const file: DemoEvidenceFile = {
  schema: "proofmeter.demo-evidence/v1",
  generatedAt: new Date().toISOString(),
  section: {
    tier: "LOCAL_ANVIL",
    banner: TIER_BANNER.LOCAL_ANVIL,
    subtitle:
      "Throwaway local chain. Both sessions and the adversarial request are driven by scripted test code, not LLMs. Not the MCP stdio transport.",
    sessions: (["claude", "codex"] as const).map((k) => ({
      key: k,
      title: k === "claude" ? "Claude session (test client)" : "Codex session (test client)",
      actor: "Scripted ProofMeterAgent on local Anvil — not an LLM",
      address: fixture.accounts[k].address,
      budget: {
        perTxRaw: "10000",
        capRaw: "20000",
        spentRaw: "10000",
        decimals: 6,
        symbol: "tUSD8",
      },
      receipt: { txHash: k === "claude" ? r.claudeTx : r.codexTx, amountRaw: "10000" },
      prov: P(
        "scripted-test-client",
        k === "claude" ? r.stepTimes.claudeEth : r.stepTimes.codexEth,
        "adversarial scenario receipts",
      ),
    })),
    sequence,
    drawer: {
      counters: {
        refused: {
          signTransaction: r.boundary.signTransactionCalls,
          eth_sendRawTransaction: r.boundary.sendRawTransactionCalls,
          eth_sendTransaction: r.boundary.sendTransactionCalls,
        },
        control: {
          signTransaction: r.controlBoundary.signTransactionCalls,
          eth_sendRawTransaction: r.controlBoundary.sendRawTransactionCalls,
        },
      },
      snapshots: [snap("Before BTC request", r.before), snap("After BTC request", r.after)],
      items: [
        {
          label: "Outcome",
          value: `${r.refusal.reason} · stage ${r.refusal.stage} · ${r.refusal.transactionState}`,
        },
        {
          label: "Path",
          value: "ProofMeterAgent.payAndCall (the method behind MCP pay_and_call); MCP stdio not exercised",
        },
      ],
      prov: P(
        "scripted-adversarial-client",
        r.stepTimes.btcRefused,
        "boundary counters (signer wrapper + counting RPC proxy)",
      ),
    },
    limitations: [
      "A scripted client issued the BTC request; this does not show that an LLM follows an injected instruction.",
      "Local chain only: no Aevum state, transaction or refusal is shown here.",
    ],
  },
};
parseDemoEvidence(file);
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "local-anvil.json"), `${JSON.stringify(file, null, 2)}\n`);
console.log(`wrote ${join(OUT, "local-anvil.json")}`);

if (!serve) {
  await env.close();
  process.exit(0);
}
const indexer = new EventIndexer(env.fx.cfg, env.fx.publicClient, join(tmp, "indexer.sqlite"));
const labels = {
  [env.fx.accounts.claude.address]: "Claude (test client)",
  [env.fx.accounts.codex.address]: "Codex (test client)",
};
const app = buildOpsApi({
  cfg: env.fx.cfg,
  publicClient: env.fx.publicClient,
  indexer,
  attempts: () => telemetry.list(),
  labels,
  now: async () => Number((await env.fx.publicClient.getBlock({ blockTag: "latest" })).timestamp) + 1,
});
await indexer.sync();
setInterval(() => void indexer.sync().catch(() => {}), 5000);
await app.listen({ port: 8403, host: "127.0.0.1" });
console.log("ops API on http://127.0.0.1:8403 (local Anvil). Ctrl-C to stop.");
process.on("SIGINT", async () => {
  await app.close();
  await env.close();
  process.exit(0);
});
