import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildProviderApp } from "@proofmeter/provider-api";
import { PAYMENT_HEADERS, policyVaultAbi } from "@proofmeter/shared";
import { DisagreementLedger } from "@proofmeter/shared/node";
import {
  type Anvil,
  deployFixture,
  type Fixture,
  type RpcProxy,
  startAnvil,
  startRpcProxy,
  writeEphemeralKeystore,
} from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { type Address, createTestClient, erc20Abi, type Hex, http, parseEther } from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnvilExplorer } from "../src/anvil-explorer.js";

/**
 * H6 P0 on the ACTUAL MCP startup path (stdio server, keystore signer, local Anvil only). The upstream RPC
 * accepts the signed payment but its acknowledgement is lost; the MCP process is restarted. Startup
 * reconciliation must not consume the recovered payment, a purchase of another resource must not start, and
 * the explicit recovery-only tool must return the ORIGINAL requestId/txHash without quoting, signing or
 * broadcasting, also when called again after delivery.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_DIST = resolve(HERE, "../../../packages/mcp-server/dist/main.js");

let anvil: Anvil;
let fx: Fixture;
let proxy: RpcProxy;
let provider: FastifyInstance;
let providerUrl: string;
let providerLedger: DisagreementLedger;
let dir: string;
let ks: ReturnType<typeof writeEphemeralKeystore>;
let netJson: string;
let quoteRequests = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "proofmeter-h6-mcp-"));
  const kdir = join(dir, "keys");
  mkdirSync(kdir);
  ks = writeEphemeralKeystore(kdir);
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    sessionAddresses: { claude: ks.address, codex: "0x00000000000000000000000000000000000c0dE5" as Address },
  });
  await createTestClient({ chain: foundry, mode: "anvil", transport: http(anvil.rpcUrl) }).setBalance({
    address: ks.address,
    value: parseEther("1"),
  });
  proxy = await startRpcProxy(anvil.rpcUrl);
  providerLedger = new DisagreementLedger(join(dir, "provider-disagreements.sqlite"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    explorer: new AnvilExplorer(fx.publicClient),
    disagreements: providerLedger,
  });
  provider.addHook("onRequest", async (req) => {
    if (req.headers[PAYMENT_HEADERS.requestId] === undefined && req.url.startsWith("/v1/")) quoteRequests++;
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  // the MCP process talks to the chain ONLY through the fault-injection proxy
  netJson = join(dir, "network.json");
  writeFileSync(
    netJson,
    JSON.stringify({ ...fx.cfg, rpcUrl: proxy.url, deploymentBlock: fx.cfg.deploymentBlock.toString() }),
  );
}, 120_000);

afterAll(async () => {
  await provider?.close();
  providerLedger?.close();
  await proxy?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function startMcp() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_DIST],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir, // never the real home: no real session registry, keystore or secrets
      PROOFMETER_NETWORK_JSON: netJson,
      PROOFMETER_PROVIDER_URL: providerUrl,
      PROOFMETER_RUNTIME: "claude",
      PROOFMETER_CAPABILITY: "owner_live",
      PROOFMETER_SESSION_ADDRESS: ks.address,
      PROOFMETER_SIGNER: "keystore",
      PROOFMETER_KEYSTORE_PATH: ks.keystorePath,
      PROOFMETER_KEYSTORE_PASSWORD_FILE: ks.passwordFile,
      PROOFMETER_SESSION_REGISTRY_DIR: join(dir, "sessions"),
      PROOFMETER_DISAGREEMENT_DB: join(dir, "mcp-disagreements.sqlite"),
      MCP_DB: join(dir, "mcp.sqlite"),
      OPS_DB: join(dir, "ops.sqlite"),
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "h6-restart", version: "0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: r.isError === true, body: JSON.parse(r.content[0]?.text ?? "null") };
  };
  return { client, call };
}

const journalRow = (requestId: string) => {
  const db = new DatabaseSync(join(dir, "mcp.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("SELECT state, tx_hash, reason FROM payment_journal WHERE request_id = ?")
      .get(requestId.toLowerCase()) as { state: string; tx_hash: string; reason: string | null } | undefined;
  } finally {
    db.close();
  }
};
const quoteRow = (requestId: string) => {
  const db = new DatabaseSync(join(dir, "provider.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("SELECT status, tx_hash FROM quotes WHERE request_id = ?")
      .get(requestId.toLowerCase()) as { status: string; tx_hash: string | null } | undefined;
  } finally {
    db.close();
  }
};
async function chain(session: Address) {
  const [receipts, transfers, ownerSpent, nonce] = await Promise.all([
    fx.publicClient.getContractEvents({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      eventName: "Receipt",
      args: { session },
      fromBlock: fx.cfg.deploymentBlock,
    }),
    fx.publicClient.getContractEvents({
      address: fx.cfg.token,
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: fx.cfg.vault },
      fromBlock: fx.cfg.deploymentBlock,
    }),
    fx.publicClient.readContract({ address: fx.cfg.vault, abi: policyVaultAbi, functionName: "ownerSpent" }),
    fx.publicClient.getTransactionCount({ address: session }),
  ]);
  return { receipts: receipts.length, transfers, ownerSpent, nonce };
}

describe.skipIf(!existsSync(MCP_DIST))(
  "H6 P0: real MCP restart with a lost broadcast acknowledgement",
  () => {
    it("startup never consumes the recovered payment; recover_payment returns the original ids; exactly once", async () => {
      const before = await chain(ks.address);
      const sends0 = proxy.stats().sendRawForwarded;

      // MCP process 1: the upstream accepts the signed pay(); its acknowledgement is dropped
      proxy.dropSendAcks(1);
      const m1 = await startMcp();
      const first = await m1.call("pay_and_call", { resource: "/v1/market-data/ETH" });
      expect(first.isError).toBe(true);
      expect(first.body).toMatchObject({
        status: "pending",
        reasonCode: "broadcast_unknown",
        doNotSubmitAnotherPayment: true,
      });
      const requestId = first.body.requestId as Hex;
      const txHash = first.body.txHash as Hex;
      expect(proxy.stats()).toMatchObject({ acksDropped: 1 });
      expect(proxy.stats().sendRawForwarded - sends0).toBe(1);
      await m1.client.close(); // process 1 ends

      // MCP process 2: startup reconciliation runs. It must NOT claim/deliver (nobody would receive it).
      const m2 = await startMcp();
      await m2.client.listTools(); // startup has completed
      expect(journalRow(requestId)).toMatchObject({ state: "rpc_verified", tx_hash: txHash });
      expect(quoteRow(requestId)).toEqual({ status: "issued", tx_hash: null });
      const quotesAfterStartup = quoteRequests;

      // a purchase of ANOTHER resource is refused while the original is unrecovered: no quote, no signature
      const other = await m2.call("pay_and_call", { resource: "/v1/market-data/BTC" });
      expect(other.isError).toBe(true);
      expect(other.body).toMatchObject({ reasonCode: "unresolved_payment_exists", requestId, txHash });
      expect(quoteRequests).toBe(quotesAfterStartup);

      // recovery-only, keyed by the ORIGINAL requestId and txHash
      const wrong = await m2.call("recover_payment", { requestId, txHash: `0x${"00".repeat(32)}` });
      expect(wrong.body).toMatchObject({ reasonCode: "tx_hash_mismatch" });
      const rec = await m2.call("recover_payment", { requestId, txHash });
      expect(rec.isError).toBe(false);
      expect(rec.body.recovered).toBe(true);
      expect(rec.body.audit.requestId.toLowerCase()).toBe(requestId);
      expect(rec.body.audit.transactionHash.toLowerCase()).toBe(txHash);
      expect(rec.body.audit.settlementEvidence.explorer.status).toBe("agree");
      expect(rec.body.resource.symbol).toBe("ETH");

      // again after delivery (e.g. the caller lost the first answer): replay, never a new payment
      await m2.client.close();
      const m3 = await startMcp();
      const again = await m3.call("recover_payment", { requestId, txHash });
      expect(again.isError).toBe(false);
      expect(again.body.audit).toEqual(rec.body.audit);
      expect(again.body.resource).toEqual(rec.body.resource);
      await m3.client.close();

      // exactly once
      const after = await chain(ks.address);
      expect(after.receipts - before.receipts).toBe(1);
      const newTransfers = after.transfers.slice(before.transfers.length);
      expect(newTransfers).toHaveLength(1);
      expect(newTransfers[0]?.transactionHash).toBe(txHash);
      expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
      expect(after.nonce - before.nonce).toBe(1);
      expect(proxy.stats().sendRawForwarded - sends0).toBe(1); // one broadcast, ever
      expect(quoteRequests).toBe(quotesAfterStartup); // recovery never quoted
      expect(quoteRow(requestId)).toEqual({ status: "delivered", tx_hash: txHash });

      // persistent recovery evidence; nothing here is a disagreement
      const ledger = new DisagreementLedger(join(dir, "mcp-disagreements.sqlite"));
      expect(ledger.recoveries(requestId)).toMatchObject([
        { txHash, fromState: "broadcast_unknown", toState: "delivered" },
      ]);
      expect(ledger.list()).toEqual([]);
      ledger.close();
      expect(providerLedger.list()).toEqual([]);
    }, 180_000);
  },
);
