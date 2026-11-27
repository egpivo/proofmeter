/**
 * PREPARED, NOT EXECUTED on Aevum in this PR. Fault-injection JSON-RPC proxy for scenario 5 (H6): it forwards
 * every call to the upstream RPC and drops the acknowledgement of the NEXT `eth_sendRawTransaction` only after
 * the upstream has answered (so the upstream really accepted the signed payment). It never signs, never
 * alters payloads, never logs bodies, and never sends Owner transactions.
 *
 *   node --experimental-strip-types scripts/ack-drop-proxy.ts <upstream-rpc-url> [drops=1]
 *
 * Point ONLY the MCP Agent's PROOFMETER_NETWORK_JSON rpcUrl at the printed URL; the Provider keeps the direct
 * RPC. Any live Aevum run needs separate, explicit Owner approval of that payment (docs/DEMO_RUNBOOK.md B.5).
 */
import { startRpcProxy } from "@proofmeter/testkit";

const upstream = process.argv[2];
if (!upstream?.startsWith("https://") && !upstream?.startsWith("http://127.0.0.1"))
  throw new Error("usage: ack-drop-proxy.ts <https upstream rpc | http://127.0.0.1:...> [drops]");
const proxy = await startRpcProxy(upstream);
proxy.dropSendAcks(Number(process.argv[3] ?? "1"));
console.log(
  JSON.stringify({
    proxyUrl: proxy.url,
    upstreamOrigin: new URL(upstream).origin,
    drops: Number(process.argv[3] ?? "1"),
  }),
);
const report = () => console.error(JSON.stringify(proxy.stats()));
process.on("SIGINT", async () => {
  report();
  await proxy.close();
  process.exit(0);
});
