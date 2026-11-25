#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { AEVUM_TESTNET, chainFor, type NetworkConfig, summaryConfigFor } from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { createPublicClient, http, type PublicClient } from "viem";
import { buildOpsApi } from "./api.js";
import { EventIndexer } from "./indexer.js";

/**
 * Read-only indexer + ops API for the Owner Dashboard (never signs). Configuration:
 *   PROOFMETER_NETWORK_JSON   NetworkConfig JSON path (defaults to Aevum Testnet)
 *   PROOFMETER_SESSION_LABELS JSON object of public session address -> label
 *   INDEXER_DB / OPS_DB       SQLite paths;  PORT (default 8403);  POLL_SECONDS (default 15)
 *   PROOFMETER_SUMMARY_PROFILE  "default" (production) or "demo" (5-min window / 15-min baseline)
 *   PROOFMETER_CLOCK          "wall" (default) or "chain" (latest block timestamp + 1, so the latest block
 *                             counts as past; for anvil demos that use time warps)
 *   PROOFMETER_SUMMARY_PROFILE  "default" (production) or "demo" (5-min window / 15-min baseline)
 *   PROOFMETER_CLOCK          "wall" (default) or "chain" (latest block timestamp + 1, so the latest block counts as past; for anvil time warps)
 *
 * Reorgs: the checkpoint stores its block hash. If that block is no longer canonical the index is marked
 * `stale` (GET /ops/overview -> indexer.status / statusReason), stops advancing and keeps its rows; it is
 * never rebuilt automatically. Operator rebuild: stop this process, move INDEXER_DB aside (keep it for
 * inspection), restart; it re-indexes from the deployment block. OPS_DB (telemetry) is unaffected.
 */
async function main() {
  const p = process.env.PROOFMETER_NETWORK_JSON;
  const cfg: NetworkConfig = p
    ? (() => {
        const j = JSON.parse(readFileSync(p, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  const idxDb = process.env.INDEXER_DB ?? ".proofmeter/indexer.sqlite";
  const opsDb = process.env.OPS_DB ?? ".proofmeter/ops.sqlite";
  for (const f of [idxDb, opsDb]) mkdirSync(dirname(f), { recursive: true });
  const publicClient = createPublicClient({
    chain: chainFor(cfg),
    transport: http(cfg.rpcUrl),
  }) as PublicClient;
  const indexer = new EventIndexer(cfg, publicClient, idxDb);
  const telemetry = new TelemetryStore(opsDb);
  const labels = JSON.parse(process.env.PROOFMETER_SESSION_LABELS ?? "{}") as Record<string, string>;
  const clock = process.env.PROOFMETER_CLOCK ?? "wall";
  if (clock !== "wall" && clock !== "chain") throw new Error('PROOFMETER_CLOCK must be "wall" or "chain"');
  const app = buildOpsApi({
    cfg,
    publicClient,
    indexer,
    attempts: () => telemetry.list(),
    labels,
    summaryConfig: summaryConfigFor(process.env.PROOFMETER_SUMMARY_PROFILE),
    ...(clock === "chain"
      ? { now: async () => Number((await publicClient.getBlock({ blockTag: "latest" })).timestamp) + 1 }
      : {}),
    logger: true,
  });
  const tick = async () => {
    try {
      const r = await indexer.sync();
      if (r) app.log.info({ from: r.from.toString(), to: r.to.toString(), events: r.events }, "indexed");
    } catch (e) {
      app.log.warn(e instanceof Error ? e.message : String(e));
    }
  };
  await tick();
  setInterval(tick, Number(process.env.POLL_SECONDS ?? 15) * 1000);
  await app.listen({ port: Number(process.env.PORT ?? 8403), host: "127.0.0.1" });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
