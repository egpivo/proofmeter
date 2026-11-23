#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AEVUM_TESTNET, chainFor, type NetworkConfig } from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { type Address, createPublicClient, http, isAddress, type PublicClient } from "viem";
import { ProofMeterAgent } from "./agent.js";
import { AuditStore } from "./audit-store.js";
import { anvilUnlockedSigner } from "./signer.js";

/**
 * MCP stdio server for ONE runtime. Configuration (no secrets, by design):
 *   PROOFMETER_RUNTIME          "claude" | "codex" (label used in telemetry)
 *   PROOFMETER_SESSION_ADDRESS  public address of this runtime's session key
 *   PROOFMETER_NETWORK_JSON     NetworkConfig JSON path (defaults to Aevum Testnet, read-only)
 *   PROOFMETER_PROVIDER_URL     Provider API base URL (default http://127.0.0.1:8402)
 *   MCP_DB / OPS_DB             SQLite paths
 * Signing: only the anvil-unlocked signer (chain 31337) is available from the CLI. There is no
 * private-key environment variable and live (Aevum) signing is disabled in this build.
 */
async function main() {
  const runtime = process.env.PROOFMETER_RUNTIME ?? "unknown";
  const addr = process.env.PROOFMETER_SESSION_ADDRESS;
  if (!addr || !isAddress(addr)) throw new Error("PROOFMETER_SESSION_ADDRESS must be a public address");
  const cfgPath = process.env.PROOFMETER_NETWORK_JSON;
  const cfg: NetworkConfig = cfgPath
    ? (() => {
        const j = JSON.parse(readFileSync(cfgPath, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  const mcpDb = process.env.MCP_DB ?? `.proofmeter/mcp-${runtime}.sqlite`;
  const opsDb = process.env.OPS_DB ?? ".proofmeter/ops.sqlite";
  for (const p of [mcpDb, opsDb]) mkdirSync(dirname(p), { recursive: true });
  const agent = new ProofMeterAgent({
    cfg,
    publicClient: createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) }) as PublicClient,
    signer: anvilUnlockedSigner(addr as Address),
    runtime,
    providerUrl: process.env.PROOFMETER_PROVIDER_URL ?? "http://127.0.0.1:8402",
    audits: new AuditStore(mcpDb),
    telemetry: new TelemetryStore(opsDb),
  });
  const { createMcpServer } = await import("./tools.js");
  await createMcpServer(agent).connect(new StdioServerTransport());
}

main().catch((e) => {
  // stderr only; stdout is the MCP channel
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
