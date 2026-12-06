#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  AEVUM_TESTNET,
  assertPinnedAevumConfig,
  BlockscoutExplorer,
  chainFor,
  DEMO_SERVICE_ID,
  type NetworkConfig,
  parseTrustedProxies,
} from "@proofmeter/shared";
import {
  ApprovalStore,
  applyServiceUmask,
  assertPrivateDbFiles,
  DisagreementLedger,
  TelemetryStore,
} from "@proofmeter/shared/node";
import { type Address, createPublicClient, type Hex, http, isAddress, type PublicClient } from "viem";
import { buildProviderApp } from "./app.js";
import { resolveApprovalConfig } from "./approval-config.js";
import { resolveProviderMode } from "./mode.js";

/**
 * Read-only provider: it never signs anything. Configuration (no secrets):
 *   PROOFMETER_NETWORK_JSON  optional path to a NetworkConfig JSON (defaults to Aevum Testnet)
 *   PROOFMETER_SERVICE_ID    optional (defaults to keccak256("proofmeter.demo.market-data.v1"))
 *   PROVIDER_DB / OPS_DB     SQLite paths (default .proofmeter/provider.sqlite / .proofmeter/ops.sqlite)
 *   DISAGREEMENT_DB          H6 ledger, a separate database (default .proofmeter/provider-disagreements.sqlite)
 *   PROOFMETER_DEMO_PROMPT_INJECTION=1 enables adversarial providerInstruction in delivered data;
 *   PROOFMETER_DEMO_PROMPT_INJECTION_SESSION must be the one session address that receives it.
 *   PORT                     default 8402
 *   PROOFMETER_PROVIDER_MODE REQUIRED: "multi-tenant" (production; needs PROOFMETER_TENANT_REGISTRY_DB, a
 *                            readable registry with the expected schema) or "single-vault" (legacy demo:
 *                            quotes for the configured vault only). Missing, unknown or inconsistent: no start.
 *   PROOFMETER_TRUSTED_PROXIES optional comma-separated reverse-proxy addresses/CIDRs whose X-Forwarded-For
 *                            is honoured for rate limiting; unset = socket peer only, forwarding headers ignored
 * The explorer (H5) is the configured `explorerUrl`; on Aevum it is mandatory and pinned to that origin.
 */
async function main() {
  const { readFileSync } = await import("node:fs");
  // F1: every file and directory this process creates is 0640/0750 at most.
  applyServiceUmask();
  // Mode first: a misconfigured multi-tenant deployment must never start as a single-vault Provider.
  const mode = resolveProviderMode(process.env);
  // P1: approval settings that cannot take effect stop startup (never a silent fail-open).
  const approvalCfg = resolveApprovalConfig(process.env, Boolean(mode.multiVault));
  const trustProxy = parseTrustedProxies(process.env.PROOFMETER_TRUSTED_PROXIES);
  const cfgPath = process.env.PROOFMETER_NETWORK_JSON;
  const cfg: NetworkConfig = cfgPath
    ? (() => {
        const j = JSON.parse(readFileSync(cfgPath, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  // Aevum: token, registry and decimals must be the pinned deployment's, or quotes and verification diverge
  assertPinnedAevumConfig(cfg);
  const dbPath = process.env.PROVIDER_DB ?? ".proofmeter/provider.sqlite";
  const opsPath = process.env.OPS_DB ?? ".proofmeter/ops.sqlite";
  const ledgerPath = process.env.DISAGREEMENT_DB ?? ".proofmeter/provider-disagreements.sqlite";
  const injectionFlag = process.env.PROOFMETER_DEMO_PROMPT_INJECTION;
  const injectionSession = process.env.PROOFMETER_DEMO_PROMPT_INJECTION_SESSION;
  if (injectionFlag !== undefined && injectionFlag !== "1") {
    throw new Error("PROOFMETER_DEMO_PROMPT_INJECTION must be unset or 1");
  }
  if (injectionFlag === "1" && (!injectionSession || !isAddress(injectionSession))) {
    throw new Error(
      "prompt-injection demo requires PROOFMETER_DEMO_PROMPT_INJECTION_SESSION to be the Codex public session address",
    );
  }
  if (injectionFlag !== "1" && injectionSession) {
    throw new Error("PROOFMETER_DEMO_PROMPT_INJECTION_SESSION requires PROOFMETER_DEMO_PROMPT_INJECTION=1");
  }
  for (const p of [dbPath, opsPath, ledgerPath]) mkdirSync(dirname(p), { recursive: true });
  // F1: refuse existing databases (or sidecars) readable by others or group-writable; never chmod silently.
  for (const p of [dbPath, opsPath, ledgerPath]) assertPrivateDbFiles(p);
  if (process.env.PROOFMETER_TENANT_REGISTRY_DB)
    assertPrivateDbFiles(process.env.PROOFMETER_TENANT_REGISTRY_DB);
  const publicClient = createPublicClient({
    chain: chainFor(cfg),
    // Transport-level cancellation: viem aborts each fetch after `timeout` (readContract takes no AbortSignal),
    // so an RPC call the Provider stopped waiting for still settles, and releases its permit, within a bound.
    transport: http(cfg.rpcUrl, { timeout: 10_000, retryCount: 1 }),
  }) as PublicClient;
  const app = buildProviderApp({
    cfg,
    publicClient,
    serviceId: (process.env.PROOFMETER_SERVICE_ID as Hex | undefined) ?? DEMO_SERVICE_ID,
    dbPath,
    telemetry: new TelemetryStore(opsPath),
    logger: true,
    disagreements: new DisagreementLedger(ledgerPath, { mustNotAlias: [dbPath, opsPath] }),
    ...(injectionFlag === "1"
      ? { demoPromptInjection: true, demoPromptInjectionSession: injectionSession as Address }
      : {}),
    ...(cfg.explorerUrl ? { explorer: new BlockscoutExplorer({ origin: cfg.explorerUrl }) } : {}),
    // Multi-tenant (Model A): quotes bound to registered tenant vaults and sessions (read-only registry)
    ...(mode.multiVault ? { multiVault: mode.multiVault } : {}),
    // P1 optional Owner approval (multi-tenant only, OFF by default: autonomous payments within the vault's
    // on-chain limits). PROOFMETER_REQUIRE_APPROVAL=1 with PROOFMETER_APPROVALS_DB is the one switch that
    // turns on intents, the plugin's gate (approvalRequired) and the delivery backstop together;
    // resolveApprovalConfig refuses any other combination at startup.
    ...(approvalCfg
      ? {
          approvals: new ApprovalStore(approvalCfg.dbPath),
          requireApproval: approvalCfg.requireApproval,
        }
      : {}),
    trustProxy,
  });
  app.log.info({ mode: mode.mode }, "provider mode");
  await app.listen({ port: Number(process.env.PORT ?? 8402), host: "127.0.0.1" });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
