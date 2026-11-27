/**
 * READ-ONLY H5 check of the historical M1 payment against the live Aevum RPC and explorer.
 * It reads only: eth_chainId, receipts, transactions, blocks and the explorer's public API.
 * No wallet, no key, no broadcast. It does NOT alter the M1 delivery record or its (RPC-only) audit.
 *
 *   node --experimental-strip-types scripts/h5-m1-check.ts [txHash]
 */
import {
  AEVUM_TESTNET,
  BlockscoutExplorer,
  chainFor,
  crossVerifyWithExplorer,
  DEMO_SERVICE_ID,
  verifyPayment,
} from "@proofmeter/shared";
import { createPublicClient, type Hex, http, type PublicClient } from "viem";

const M1 = "0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9";
const tx = (process.argv[2] ?? M1) as Hex;
const cfg = AEVUM_TESTNET;
const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) }) as PublicClient;
const explorer = new BlockscoutExplorer({ origin: cfg.explorerUrl as string });

const rcpt = await client.getTransactionReceipt({ hash: tx });
const { parseEventLogs } = await import("viem");
const { policyVaultAbi } = await import("@proofmeter/shared");
const r = parseEventLogs({ abi: policyVaultAbi, eventName: "Receipt", logs: rcpt.logs })[0];
if (!r) throw new Error("no Receipt in transaction");
const rpc = await verifyPayment(
  client,
  cfg,
  {
    requestId: r.args.requestId,
    serviceId: DEMO_SERVICE_ID,
    amountRaw: r.args.amount,
    serviceVersion: Number(r.args.serviceVersion),
    payee: r.args.payee,
  },
  tx,
);
const verdict = await crossVerifyWithExplorer(explorer, cfg, rpc);
const out = {
  readOnly: true,
  transaction: tx,
  rpc: {
    status: rpc.status,
    blockNumber: rpc.blockNumber?.toString(),
    blockHash: rpc.blockHash,
    failed: rpc.checks.filter((c) => !c.ok).map((c) => c.id),
  },
  explorer: verdict,
  note: "Read-only H5 check. The historical M1 audit remains RPC-only; this does not change it.",
};
console.log(JSON.stringify(out, null, 2));
if (rpc.status !== "verified" || verdict.outcome !== "agree") process.exitCode = 1;
