// RG-5/RG-6 helper: runs EventIndexer (built dist) in reorgRewind mode and SIGKILLs itself at a chosen point.
// argv: <cfgJson> <dbPath> <mode: before|after|none> <killAtChunkIndex>
import { createPublicClient, http } from "viem";
import { foundry } from "viem/chains";
import { EventIndexer } from "../dist/indexer.js";

const [cfgJson, dbPath, mode, killAt] = process.argv.slice(2);
const cfg = JSON.parse(cfgJson, (_k, v) =>
  typeof v === "string" && /^[0-9]+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
);
const client = createPublicClient({ chain: foundry, transport: http(cfg.rpcUrl) });
let chunk = 0;
const kill = () => process.kill(process.pid, "SIGKILL");
const hooks =
  mode === "before"
    ? { beforeCommit: () => (chunk++ === Number(killAt) ? kill() : undefined) }
    : mode === "rewind"
      ? { beforeRewindCommit: () => kill() }
      : mode === "after"
        ? { afterCommit: () => (chunk++ === Number(killAt) ? kill() : undefined) }
        : {};
const idx = new EventIndexer(cfg, client, dbPath, {
  chunkSize: 4n,
  confirmations: 6n,
  journalMode: "delete",
  reorgRewind: true,
  hooks,
});
await idx.sync();
idx.close();
process.stdout.write("done\n");
