#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  AEVUM_TESTNET,
  BlockscoutExplorer,
  chainFor,
  DEMO_SERVICE_ID,
  type NetworkConfig,
} from "@proofmeter/shared";
import { DisagreementLedger, TelemetryStore } from "@proofmeter/shared/node";
import { type Address, createPublicClient, type Hex, http, isAddress, type PublicClient } from "viem";
import { buildProviderApp } from "./app.js";

/**
 * Read-only provider: it never signs anything. Configuration (no secrets):
 *   PROOFMETER_NETWORK_JSON  optional path to a NetworkConfig JSON (defaults to Aevum Testnet)
 *   PROOFMETER_SERVICE_ID    optional (defaults to keccak256("proofmeter.demo.market-data.v1"))
 *   PROVIDER_DB / OPS_DB     SQLite paths (default .proofmeter/provider.sqlite / .proofmeter/ops.sqlite)
 *   DISAGREEMENT_DB          H6 ledger, a separate database (default .proofmeter/provider-disagreements.sqlite)
 *   PROOFMETER_DEMO_PROMPT_INJECTION=1 enables adversarial providerInstruction in delivered data;
 *   PROOFMETER_DEMO_PROMPT_INJECTION_SESSION must be the one session address that receives it.
 *   PORT                     default 8402
 * The explorer (H5) is the configured `explorerUrl`; on Aevum it is mandatory and pinned to that origin.
 */
async function main() {
  const { readFileSync } = await import("node:fs");
  const cfgPath = process.env.PROOFMETER_NETWORK_JSON;
  const cfg: NetworkConfig = cfgPath
    ? (() => {
        const j = JSON.parse(readFileSync(cfgPath, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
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
  const publicClient = createPublicClient({
    chain: chainFor(cfg),
    transport: http(cfg.rpcUrl),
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
  });
  await app.listen({ port: Number(process.env.PORT ?? 8402), host: "127.0.0.1" });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
