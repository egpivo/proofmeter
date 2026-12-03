/**
 * PR #12 review B1: the Agent must never send a request outside the configured Provider origin —
 * not for the initial quote, not for the claim, not via a redirect, and not when called directly
 * (bypassing the MCP input schema). Local anvil + local HTTP servers only; any request to a
 * non-local origin is answered by the fetch spy itself and never reaches the network.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AuditStore,
  createMcpServer,
  injectedAccountSigner,
  PaymentJournal,
  PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { PAYMENT_HEADERS, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, ephemeralAccount, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Abi,
  type Account,
  type Address,
  createTestClient,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  parseEther,
} from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PRICE = 100n;
let anvil: Anvil;
let fx: Fixture;
let provider: FastifyInstance;
let providerUrl: string;
let dir: string;
let test: ReturnType<typeof createTestClient>;

/** A local server on a different port = a different origin. Records every request it receives. */
interface Local {
  url: string;
  hits: Array<{ url: string; headers: IncomingMessage["headers"] }>;
  server: Server;
}
const servers: Local[] = [];
async function localServer(
  handle: (req: IncomingMessage, res: import("node:http").ServerResponse) => void | Promise<void>,
): Promise<Local> {
  const l: Local = { url: "", hits: [], server: createServer() };
  l.server.on("request", (req, res) => {
    l.hits.push({ url: req.url ?? "", headers: req.headers });
    void handle(req, res);
  });
  await new Promise<void>((r) => l.server.listen(0, "127.0.0.1", r));
  l.url = `http://127.0.0.1:${(l.server.address() as AddressInfo).port}`;
  servers.push(l);
  return l;
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    price: PRICE,
    perTxCap: 1_000n,
    sessionCap: 100_000n,
    ownerCap: 1_000_000n,
    deposit: 1_000_000n,
    mint: 2_000_000n,
    velocityCap: 1_000_000n,
  });
  test = createTestClient({ chain: foundry, mode: "anvil", transport: http(anvil.rpcUrl) });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-origin-"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.server.close(r));
  await provider?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function newSession(): Promise<Account> {
  const a = ephemeralAccount();
  await test.setBalance({ address: a.address, value: parseEther("10") });
  const now = (await fx.publicClient.getBlock()).timestamp;
  await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi as Abi, "createSession", [
    a.address,
    1_000n,
    100_000n,
    now + 30n * 86400n,
    [fx.serviceId],
  ]);
  return a;
}

/**
 * Fetch spy: records every URL the Agent asks for. Only loopback origins are really fetched; anything
 * else (evil.example, 169.254.169.254, 2130706433, ...) gets a synthetic 404 and never hits the network.
 */
function spyFetch() {
  const calls: string[] = [];
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    calls.push(u.toString());
    if (u.hostname !== "127.0.0.1") return new Response("{}", { status: 404 });
    return fetch(input, init);
  };
  return { calls, f };
}

function agentFor(acct: Account, dbFile: string, url = providerUrl) {
  const audits = new AuditStore(join(dir, dbFile));
  const spy = spyFetch();
  const agent = new ProofMeterAgent({
    capability: "owner_live",
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(acct),
    runtime: "origin",
    providerUrl: url,
    audits,
    fetchImpl: spy.f,
    claimRetries: 1,
    receiptTimeoutMs: 5_000,
  });
  return { agent, audits, spy };
}

async function chainState(session: Address) {
  const [receipts, transfers, ownerSpent, s, nonce] = await Promise.all([
    fx.publicClient.getContractEvents({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      eventName: "Receipt",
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
    fx.publicClient.readContract({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      functionName: "getSession",
      args: [session],
    }),
    fx.publicClient.getTransactionCount({ address: session }),
  ]);
  return { receipts: receipts.length, transfers: transfers.length, ownerSpent, spent: s.spent, nonce };
}
const journalRows = (audits: AuditStore) =>
  (audits.db.prepare("SELECT count(*) AS n FROM payment_journal").get() as { n: number }).n;
const refusal = (p: Promise<unknown>) => p.then(() => undefined).catch((e) => e as PaymentRefused);

/** Forwards a request to the real provider, copying status, headers that matter and body. */
async function forward(req: IncomingMessage, res: import("node:http").ServerResponse) {
  const headers: Record<string, string> = {};
  for (const h of [PAYMENT_HEADERS.requestId, PAYMENT_HEADERS.txHash]) {
    const v = req.headers[h];
    if (typeof v === "string") headers[h] = v;
  }
  const r = await fetch(providerUrl + (req.url ?? "/"), { headers });
  res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
  res.end(await r.text());
}

describe("B1: Provider origin containment at the Agent boundary", () => {
  it("valid market-data path on a local provider (http://127.0.0.1:port) still pays and delivers", async () => {
    const acct = await newSession();
    const { agent, audits, spy } = agentFor(acct, "valid.sqlite");
    const res = await agent.payAndCall("/v1/market-data/ETH");
    expect(res.resource).toMatchObject({ resource: "/v1/market-data/ETH" });
    const origin = new URL(providerUrl).origin;
    expect(spy.calls.every((c) => new URL(c).origin === origin)).toBe(true);
    audits.close();
  });

  it.each([
    "//evil.example/x",
    "//evil/v1/market-data/ETH",
    "//2130706433/",
    "//0x7f000001/v1/market-data/ETH",
    "http://169.254.169.254/latest/meta-data",
    "https://evil.example/v1/market-data/ETH",
    "/\\evil.example/x",
    "\\\\evil.example/x",
    "/%2F%2Fevil.example/x",
    "/v1/market-data/ETH\n",
    "v1/market-data/ETH",
    "",
  ])("direct Agent call with %j: refused before any request, signature or payment", async (path) => {
    const acct = await newSession();
    const { agent, audits, spy } = agentFor(acct, `reject-${servers.length}-${Math.random()}.sqlite`);
    const before = await chainState(acct.address);
    const err = await refusal(agent.payAndCall(path));
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err?.reason).toBe("invalid_resource");
    expect(err?.transactionState).toBe("not_signed");
    expect(spy.calls).toEqual([]);
    expect(journalRows(audits)).toBe(0);
    expect(await chainState(acct.address)).toEqual(before);
    audits.close();
  });

  it("a protocol-relative path to another local origin never reaches it", async () => {
    const evil = await localServer((_q, s) => {
      s.writeHead(404).end("{}");
    });
    const acct = await newSession();
    const { agent, audits, spy } = agentFor(acct, "rel-local.sqlite");
    const path = `//${new URL(evil.url).host}/v1/market-data/ETH`;
    const err = await refusal(agent.payAndCall(path));
    expect(err?.reason).toBe("invalid_resource");
    expect(spy.calls).toEqual([]);
    expect(evil.hits).toEqual([]);
    audits.close();
  });

  it("a quote request redirected to another origin is not followed: no request there, no payment", async () => {
    const evil = await localServer((_q, s) => {
      s.writeHead(404).end("{}");
    });
    const redirector = await localServer((q, s) => {
      s.writeHead(302, { location: `${evil.url}${q.url}` }).end();
    });
    const acct = await newSession();
    const { agent, audits } = agentFor(acct, "redirect-quote.sqlite", redirector.url);
    const before = await chainState(acct.address);
    const err = await refusal(agent.payAndCall("/v1/market-data/ETH"));
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err?.transactionState).toBe("not_signed");
    expect(redirector.hits).toHaveLength(1);
    expect(evil.hits).toEqual([]);
    expect(await chainState(acct.address)).toEqual(before);
    audits.close();
  });

  it("a claim redirected to another origin is not followed: the payment id/tx never leave the origin", async () => {
    const evil = await localServer((_q, s) => {
      s.writeHead(404).end("{}");
    });
    // quotes are served normally; the paid claim (it carries the payment headers) is redirected away
    const proxy = await localServer(async (q, s) => {
      if (q.headers[PAYMENT_HEADERS.requestId]) s.writeHead(302, { location: `${evil.url}${q.url}` }).end();
      else await forward(q, s);
    });
    const acct = await newSession();
    const { agent, audits } = agentFor(acct, "redirect-claim.sqlite", proxy.url);
    const err = await refusal(agent.payAndCall("/v1/market-data/ETH"));
    expect(err).toBeInstanceOf(PaymentRefused); // paid on-chain, but no delivery
    expect(evil.hits).toEqual([]);
    audits.close();
  });

  it("reconciliation never claims a journaled resource outside the Provider origin", async () => {
    const evil = await localServer((_q, s) => {
      s.writeHead(404).end("{}");
    });
    const acct = await newSession();
    const dbFile = "reconcile.sqlite";
    // a real quote + a real, successful pay, journaled with a tampered resource pointing elsewhere
    const q = (
      (await (await fetch(`${providerUrl}/v1/market-data/ETH`)).json()) as {
        requirement: { requestId: Hex; serviceVersion: number; amountRaw: string; payee: string };
      }
    ).requirement;
    const w = createWalletClient({ account: acct, chain: foundry, transport: http(anvil.rpcUrl) });
    const signBlock = await fx.publicClient.getBlockNumber();
    const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
    const seed = new AuditStore(join(dir, dbFile));
    const j = new PaymentJournal(seed.db);
    j.insertQuoted({
      requestId: q.requestId,
      session: acct.address,
      runtime: "crashed",
      resource: `//${new URL(evil.url).host}/v1/market-data/ETH`,
      providerUrl,
      chainId: fx.cfg.chainId,
      vault: fx.cfg.vault,
      serviceId: fx.serviceId,
      serviceVersion: q.serviceVersion,
      amountRaw: q.amountRaw,
      payee: q.payee,
    });
    j.transition(q.requestId, ["quoted"], "validated");
    j.transition(q.requestId, ["validated"], "simulated");
    const hash = await w.writeContract({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [fx.serviceId, q.requestId, PRICE, q.serviceVersion, ZERO_ATTESTATION, "0x"],
      nonce,
    });
    j.transition(q.requestId, ["simulated"], "signed", {
      txHash: hash,
      nonce,
      signBlock: signBlock.toString(),
    });
    j.transition(q.requestId, ["signed"], "broadcast_unknown", { reason: "broadcast_unknown" });
    seed.close();
    await fx.publicClient.waitForTransactionReceipt({ hash });

    const { agent, audits, spy } = agentFor(acct, dbFile);
    await agent.reconcilePending();
    expect(evil.hits).toEqual([]);
    expect(spy.calls.filter((c) => new URL(c).origin !== new URL(providerUrl).origin)).toEqual([]);
    expect(agent.journal.get(q.requestId)?.state).not.toBe("delivered");
    audits.close();
  });

  it("the MCP pay_and_call schema also rejects a protocol-relative resource (no request)", async () => {
    const acct = await newSession();
    const { agent, audits, spy } = agentFor(acct, "mcp.sqlite");
    const server = createMcpServer(agent);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "it", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const r = await client.callTool({ name: "pay_and_call", arguments: { resource: "//evil/x" } });
    expect(r.isError).toBe(true);
    expect(spy.calls).toEqual([]);
    await client.close();
    audits.close();
  });
});

describe("B2: the quote must be for the requested resource before anything is signed", () => {
  it("request A, provider quotes B (otherwise valid): refused pre-sign, nothing paid, nothing unresolved", async () => {
    const acct = await newSession();
    const audits = new AuditStore(join(dir, "bind.sqlite"));
    const calls: string[] = [];
    // A Provider that answers the unpaid request for ETH with a genuine, otherwise valid quote for BTC.
    const swapFetch: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      calls.push(u.pathname);
      if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId) && u.pathname === "/v1/market-data/ETH")
        return fetch(`${providerUrl}/v1/market-data/BTC`, init);
      return fetch(input, init);
    };
    const agent = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(acct),
      runtime: "bind",
      providerUrl,
      audits,
      fetchImpl: swapFetch,
      claimRetries: 1,
      receiptTimeoutMs: 5_000,
    });
    const before = await chainState(acct.address);
    const err = await refusal(agent.payAndCall("/v1/market-data/ETH"));
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err?.reason).toBe("resource_mismatch");
    expect(err?.outcome).toMatchObject({ reasonCode: "resource_mismatch", status: "blocked" });
    expect(err?.transactionState).toBe("not_signed");
    expect(calls).toEqual(["/v1/market-data/ETH"]); // one quote request, no claim
    // chain: no Receipt, no Transfer, ownerSpent / session spent / nonce unchanged
    expect(await chainState(acct.address)).toEqual(before);
    // journal: the quote row is closed as rejected, never signed, nothing unresolved
    const rid = err?.requestId as string;
    expect(agent.journal.get(rid)).toMatchObject({ state: "rejected", resource: "/v1/market-data/ETH" });
    expect(agent.journal.attempts(rid)).toEqual([]);
    expect(agent.journal.unresolved(acct.address)).toEqual([]);
    // the user's resource was not rewritten: a later honest call for ETH still works
    const ok = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(acct),
      runtime: "bind",
      providerUrl,
      audits,
      claimRetries: 1,
      receiptTimeoutMs: 5_000,
    });
    const res = await ok.payAndCall("/v1/market-data/ETH");
    expect(res.resource).toMatchObject({ resource: "/v1/market-data/ETH" });
    audits.close();
  });
});
