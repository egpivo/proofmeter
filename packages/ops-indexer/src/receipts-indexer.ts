#!/usr/bin/env node
/**
 * Receipts indexer for the remote read-only MCP server (run as unix user pm-index). Writes
 * receipts-index.sqlite in rollback-journal mode with reorg rewind, 12 confirmations by default
 * (minimum 6, enforced by EventIndexer) and the 256-block hash window. Read-only RPC (eth_getLogs,
 * eth_getBlockByNumber, eth_getTransactionReceipt); it never signs or sends anything.
 *
 *   INDEXER_DB=/srv/pm/index/receipts-index.sqlite PROOFMETER_NETWORK_JSON=... proofmeter-receipts-indexer
 * Optional: RECEIPTS_INDEXER_CONFIRMATIONS (default 12), RECEIPTS_INDEXER_INTERVAL_SEC (default 15),
 *           RECEIPTS_INDEXER_ONCE=1 (single pass).
 */
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { AEVUM_TESTNET, type NetworkConfig } from "@proofmeter/shared";
import { createPublicClient, http, type PublicClient } from "viem";
import { EventIndexer, REORG_DEFAULT_CONFIRMATIONS } from "./indexer.js";

async function main() {
  const db = process.env.INDEXER_DB;
  if (!db) throw new Error("INDEXER_DB is required");
  const cfg: NetworkConfig = process.env.PROOFMETER_NETWORK_JSON
    ? (() => {
        const j = JSON.parse(readFileSync(process.env.PROOFMETER_NETWORK_JSON as string, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  const confirmations = BigInt(process.env.RECEIPTS_INDEXER_CONFIRMATIONS ?? REORG_DEFAULT_CONFIRMATIONS);
  const fresh = !existsSync(db);
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: 10_000 }) }) as PublicClient;
  const idx = new EventIndexer(cfg, client, db, { journalMode: "delete", reorgRewind: true, confirmations });
  if (fresh) chmodSync(db, 0o640);
  const interval = Number(process.env.RECEIPTS_INDEXER_INTERVAL_SEC ?? 15) * 1000;
  for (;;) {
    const r = await idx.sync();
    if (r) console.error(`indexed ${r.from}-${r.to}: ${r.events} events`);
    if (process.env.RECEIPTS_INDEXER_ONCE === "1") break;
    await new Promise((res) => setTimeout(res, interval));
  }
  idx.close();
}

main().catch((e) => {
  // a stale index (deep reorg) stops here on purpose: the HTTP reader then serves 503, never stale rows
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
