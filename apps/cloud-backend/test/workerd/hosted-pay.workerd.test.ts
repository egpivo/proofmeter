/**
 * Option B in the real Cloudflare runtime (local workerd, started exactly like `wrangler dev` from the
 * UNMODIFIED wrangler.jsonc via wrangler's unstable_startWorker), end to end, with the production network
 * config (Aevum 44005, pinned vault build, token, registry, explorer origin). Only the Worker's outbound
 * network is replaced, by the dev outboundService hook:
 *  - the RPC (PROOFMETER_RPC_URL, the existing override) -> an isolated local Anvil FORK of Aevum;
 *  - the Auth0 issuer's JWKS -> a local test key;
 *  - the pinned Blockscout origin -> a test-only Blockscout API v2 view of the same Anvil fork.
 * Nothing is sent to Aevum except the fork's read-only state fetches. All transactions are local to Anvil.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, type KeyObject, sign as rsaSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AEVUM_TESTNET, DEMO_SERVICE_ID, policyVaultAbi } from "@proofmeter/shared";
import { VaultIndexers } from "@proofmeter/tenant";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeEventLog,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { artifact } from "../../../../packages/testkit/src/index.js";

const FORK = process.env.PM_AEVUM_FORK_RPC;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const APP = resolve(HERE, "../..");
const ISS = "https://auth.test/";
const API_AUD = "https://api.test";
const MCP_URL = "https://backend.test/mcp";
const RPC_URL = "https://rpc.fork.test/";
const CID = "claude-test-client";
const PROD_OWNER_WITH_TUSD8 = "0x3dCe28873Fe151475D01522BA242C0859800d8aE" as Address; // impersonated on the FORK only

let anvil: ChildProcess;
let anvilUrl: string;
let dir: string;
type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;
let mf: Worker | undefined;
let priv: KeyObject;
let jwk: Record<string, unknown>;
const KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const owner = privateKeyToAccount(generatePrivateKey());
let vault: Address;
let deployBlock: bigint;
let claude: Address;

// ---------------------------------------------------------------- outbound accounting
type Out = { host: string; kind: string; at: number; fg: boolean };
/** Test-initiated requests in flight: outbound calls while 0 come from the Durable Object alarm. */
let fg = 0;
/** Added latency on every RPC call (delayed RPC). */
let rpcLatencyMs = 0;
const rec = (host: string, kind: string) => outbound.push({ host, kind, at: Date.now(), fg: fg > 0 });
let outbound: Out[] = [];
let dropNextSendAck = false;
/** Delayed explorer evidence: the fake Blockscout answers 404 for transactions while set. */
let explorerHold = false;
/** RPC failures: matching JSON-RPC methods get HTTP 502 (counted, they are still subrequests). */
let rpcFault: ((method: string, afterBroadcast: boolean) => boolean) | undefined;
let broadcastSeen = false;
const pub = () => createPublicClient({ transport: http(anvilUrl) });

async function blockscout(path: string): Promise<Response> {
  const c = pub();
  const j = (v: unknown) =>
    new Response(
      JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? Number(x) : x)),
      {
        headers: { "content-type": "application/json" },
      },
    );
  let m = /^\/api\/v2\/blocks\/([0-9]+)$/.exec(path);
  if (m) {
    const b = await c.getBlock({ blockNumber: BigInt(m[1] as string) });
    return j({ height: b.number, hash: b.hash });
  }
  m = /^\/api\/v2\/transactions\/(0x[0-9a-fA-F]{64})(\/logs|\/token-transfers)?$/.exec(path);
  if (!m) return new Response("not found", { status: 404 });
  const hash = m[1] as Hex;
  const r = await c.getTransactionReceipt({ hash }).catch(() => undefined);
  if (!r) return new Response("not found", { status: 404 });
  if (!m[2])
    return j({
      hash,
      status: r.status === "success" ? "ok" : "error",
      result: r.status === "success" ? "success" : "Reverted",
      block_number: r.blockNumber,
      from: { hash: r.from },
      to: r.to ? { hash: r.to } : null,
    });
  const base = (l: (typeof r.logs)[number]) => ({
    block_number: l.blockNumber,
    block_hash: l.blockHash,
    transaction_hash: l.transactionHash,
  });
  if (m[2] === "/logs")
    return j({
      items: r.logs.map((l) => ({
        address: { hash: l.address },
        index: l.logIndex,
        topics: l.topics,
        data: l.data,
        ...base(l),
      })),
      next_page_params: null,
    });
  const items = [];
  for (const l of r.logs) {
    try {
      const e = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
      if (e.eventName !== "Transfer") continue;
      items.push({
        from: { hash: e.args.from },
        to: { hash: e.args.to },
        token: { address_hash: l.address },
        total: { value: e.args.value.toString() },
        log_index: l.logIndex,
        ...base(l),
      });
    } catch {}
  }
  return j({ items, next_page_params: null });
}

async function outboundService(req: Request): Promise<Response> {
  const u = new URL(req.url);
  if (u.origin === new URL(RPC_URL).origin) {
    const body = await req.text();
    const msg = JSON.parse(body) as { method?: string } | Array<{ method?: string }>;
    for (const x of Array.isArray(msg) ? msg : [msg]) rec("rpc", String(x.method));
    if (rpcLatencyMs) await new Promise((r) => setTimeout(r, rpcLatencyMs));
    const one = Array.isArray(msg) ? undefined : String(msg.method);
    if (one && rpcFault?.(one, broadcastSeen))
      return new Response("injected upstream failure", { status: 502 });
    if (one === "eth_sendRawTransaction") broadcastSeen = true;
    const res = await fetch(anvilUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    const text = await res.text();
    if (dropNextSendAck && !Array.isArray(msg) && msg.method === "eth_sendRawTransaction") {
      dropNextSendAck = false; // the node accepted it; the acknowledgement is lost
      return new Response("upstream connection reset", { status: 502 });
    }
    return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
  }
  if (u.origin === new URL(ISS).origin && u.pathname === "/.well-known/jwks.json") {
    rec("jwks", "jwks");
    return Response.json({ keys: [jwk] });
  }
  if (u.origin === AEVUM_TESTNET.explorerUrl) {
    rec("explorer", u.pathname.replace(/0x[0-9a-fA-F]{64}/, ":hash").replace(/[0-9]+$/, ":n"));
    if (explorerHold && u.pathname.includes("/transactions/"))
      return new Response("not found", { status: 404 });
    return blockscout(u.pathname);
  }
  rec(u.host, "UNEXPECTED");
  return new Response("blocked by test", { status: 599 });
}

// ---------------------------------------------------------------- workerd
async function start(maxSignatures: string, syncIntervalSec?: string) {
  await mf?.dispose();
  const pt = (value: string) => ({ type: "plain_text" as const, value });
  mf = await unstable_startWorker({
    config: join(APP, "wrangler.jsonc"),
    // test stand-ins for the production secrets, plus the production activation set; the wrangler.jsonc
    // vars (SIWE_*, TENANT_CORS_ORIGINS, SYNC_INTERVAL_SEC) are used unchanged
    bindings: {
      AUTH0_ISSUER: pt(ISS),
      AUTH0_AUDIENCE: pt(API_AUD),
      MCP_PUBLIC_URL: pt(MCP_URL),
      MCP_OAUTH_CLIENT_IDS: pt(CID),
      PROOFMETER_RPC_URL: pt(RPC_URL),
      HOSTED_SIGNER_KEK: pt(KEK),
      HOSTED_SIGNER_LIVE_CHAIN: pt("44005"),
      HOSTED_MAX_SIGNATURES: pt(maxSignatures),
      ...(syncIntervalSec ? { SYNC_INTERVAL_SEC: pt(syncIntervalSec) } : {}),
    },
    dev: {
      watch: false,
      persist: join(dir, "state"),
      server: { port: 0 },
      inspector: false,
      outboundService: outboundService as never,
      structuredLogsHandler: (l: { message?: string }) => {
        if (process.env.PM_WORKERD_LOGS) console.log("WORKERD_LOG", l.message);
      },
    },
  } as never);
  await mf.ready;
}
/** A new workerd process; returns once its first alarm (1 s after the first request) has run. */
async function restart(maxSignatures: string, syncIntervalSec?: string) {
  await start(maxSignatures, syncIntervalSec);
  if (!vault) return; // before onboarding there is nothing to index
  await (mf as Worker).fetch("https://backend.test/api/health"); // wakes the object, schedules the alarm
  await new Promise((r) => setTimeout(r, 1_300));
  await quiet();
}

// ---------------------------------------------------------------- per-invocation measurement
const SUBREQUEST_BUDGET = 45; // apps/cloud-backend/src/subrequest-budget.ts; the platform limit is 50
const table: Array<{ call: string; total: number; signToBroadcast?: number }> = [];
async function measured<T>(call: string, fn: () => Promise<T>) {
  outbound = [];
  const r = await fn();
  const seq = outbound.filter((o) => o.fg).map((o) => `${o.host}:${o.kind}`);
  const by: Record<string, number> = {};
  for (const k of seq) by[k] = (by[k] ?? 0) + 1;
  // signing segment: from the pre-sign nonce read (the first call after the budget check) to the broadcast
  const send = seq.indexOf("rpc:eth_sendRawTransaction");
  const from = send < 0 ? -1 : seq.lastIndexOf("rpc:eth_getTransactionCount", send);
  const row = {
    call,
    total: seq.length,
    ...(send >= 0 && from >= 0 ? { signToBroadcast: send - from + 1 } : {}),
  };
  table.push(row);
  console.info("WORKERD_INVOCATION", JSON.stringify({ ...row, by }));
  if (process.env.PM_WORKERD_SEQ) console.info("WORKERD_SEQ", call, seq.join(" "));
  expect(seq.filter((k) => k.endsWith("UNEXPECTED"))).toHaveLength(0);
  expect(seq.length).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  return { r, count: (k: string) => by[k] ?? 0 };
}
/** Waits until no outbound call was made for `ms` (the post-restart alarm has finished). */
async function quiet(ms = 1_500) {
  for (let i = 0; i < 120; i++) {
    const last = outbound.at(-1)?.at ?? 0;
    if (Date.now() - last >= ms) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const recover = (b: { requestId: string; txHash: string }) =>
  mcp(mcpTok(PAY), "recover_payment", { requestId: b.requestId, txHash: b.txHash });
function expectPending(body: Record<string, unknown>, original?: Record<string, unknown>) {
  expect(body.doNotSubmitAnotherPayment).toBe(true);
  expect(body.requestId).toMatch(/.+/);
  expect(body.txHash).toMatch(/^0x[0-9a-f]{64}$/i);
  if (original)
    expect({ r: body.requestId, t: body.txHash }).toEqual({ r: original.requestId, t: original.txHash });
}
function expectNoNewPayment(m: { count: (k: string) => number }) {
  // recovery never quotes, signs or broadcasts: no nonce read for signing, no fee estimate, no send
  expect(m.count("rpc:eth_sendRawTransaction")).toBe(0);
  expect(m.count("rpc:eth_maxPriorityFeePerGas")).toBe(0);
  expect(m.count("rpc:eth_estimateGas")).toBe(0);
}

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(claims: Record<string, unknown>) {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64u({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64u({ iss: ISS, iat, exp: iat + 600, ...claims })}`;
  return `${body}.${rsaSign("sha256", Buffer.from(body), priv).toString("base64url")}`;
}
const ownerTok = () => jwt({ aud: API_AUD, sub: "auth0|alice" });
const mcpTok = (scope: string) => jwt({ aud: MCP_URL, sub: "auth0|alice", azp: CID, scope });
const PAY = "openid proofmeter.read proofmeter.pay";

async function api(path: string, payload?: unknown) {
  fg++;
  const r = await (mf as Worker)
    .fetch(`https://backend.test${path}`, {
      method: payload === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${ownerTok()}`, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    .finally(() => fg--);
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}
let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  fg++;
  const r = await (mf as Worker)
    .fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    })
    .finally(() => fg--);
  const text = await r.text();
  if (r.status !== 200) return { status: r.status, body: JSON.parse(text) };
  const j = JSON.parse(text) as { result: { content: Array<{ text: string }> } };
  return { status: r.status, body: JSON.parse(j.result.content[0]?.text as string) };
}

// ---------------------------------------------------------------- chain helpers (local fork only)
const chain = {
  id: 44005,
  name: "aevum-fork",
  nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 },
  rpcUrls: { default: { http: [] as string[] } },
} as const;
const tc = () => createTestClient({ chain, mode: "anvil", transport: http(anvilUrl) });
const wc = (account: typeof owner) => createWalletClient({ account, chain, transport: http(anvilUrl) });
const wait = (hash: Hex) => pub().waitForTransactionReceipt({ hash });
const nonce = (a: Address) => pub().getTransactionCount({ address: a });
const spent = async () =>
  (
    await pub().readContract({
      address: vault,
      abi: policyVaultAbi,
      functionName: "getSession",
      args: [claude],
    })
  ).spent;
async function ownerWrite(functionName: string, args: unknown[]) {
  return wait(
    await wc(owner).writeContract({ address: vault, abi: policyVaultAbi, functionName, args } as never),
  );
}
const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

beforeAll(async () => {
  if (!FORK) return;
  dir = mkdtempSync(join(tmpdir(), "pm-workerd-"));
  ({ privateKey: priv } = generateKeyPairSync("rsa", { modulusLength: 2048 }));
  jwk = { ...createPublicKey(priv).export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const port = await freePort();
  anvil = spawn("anvil", ["--port", String(port), "--silent", "--fork-url", FORK, "--chain-id", "44005"], {
    stdio: "ignore",
  });
  anvilUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await pub().getBlockNumber();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const t = tc();
  await t.setBalance({ address: owner.address, value: parseEther("10") });
  // tUSD8 for the test Owner: moved on the local fork from an existing holder (never on Aevum)
  await t.impersonateAccount({ address: PROD_OWNER_WITH_TUSD8 });
  await t.setBalance({ address: PROD_OWNER_WITH_TUSD8, value: parseEther("1") });
  await wait(
    await createWalletClient({
      account: PROD_OWNER_WITH_TUSD8,
      chain,
      transport: http(anvilUrl),
    }).writeContract({
      address: AEVUM_TESTNET.token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [owner.address, 100_000n],
    }),
  );
  await t.stopImpersonatingAccount({ address: PROD_OWNER_WITH_TUSD8 });
  await start("2");
}, 300_000);

afterAll(async () => {
  await mf?.dispose();
  anvil?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!FORK)("Option B in workerd against an Anvil fork of Aevum", () => {
  it("onboards through the real Tenant API inside the Durable Object (SIWE, vault, hosted session)", async () => {
    const c = await api("/api/onboarding/owner-challenge", { ownerAddress: owner.address });
    expect(c.status).toBe(200);
    const sig = await owner.signMessage({ message: String(c.json.message) });
    expect((await api("/api/onboarding/owner-proof", { nonce: c.json.nonce, signature: sig })).status).toBe(
      200,
    );
    const pv = artifact("PolicyVault.sol", "PolicyVault");
    const r = await wait(
      await wc(owner).deployContract({
        abi: pv.abi,
        bytecode: pv.bytecode,
        args: [AEVUM_TESTNET.token, AEVUM_TESTNET.registry],
      }),
    );
    vault = getAddress(r.contractAddress as Address);
    deployBlock = r.blockNumber;
    await tc().mine({ blocks: 80 }); // past the finalized/safe tags and 12 confirmations
    const v = await api("/api/onboarding/vault", { deployTx: r.transactionHash });
    expect(v.json).toMatchObject({ vault });
    await wait(
      await wc(owner).writeContract({
        address: AEVUM_TESTNET.token,
        abi: erc20Abi,
        functionName: "approve",
        args: [vault, 100_000n],
      }),
    );
    await ownerWrite("deposit", [100_000n]);
    await ownerWrite("setOwnerCap", [100_000n]);
    await ownerWrite("setVelocity", [1_000_000n, 3600n]);
    const prep = await api("/api/hosted-session/prepare", {});
    expect(prep.status).toBe(200);
    claude = getAddress(String(prep.json.sessionAddress));
    // the Owner's proposed demo policy: 10000 per payment, 20000 total, 24 h, market data only
    const now = Number((await pub().getBlock()).timestamp);
    // session cap 50000 here (not the proposed 20000) so the Free-plan scenarios below fit five payments
    await ownerWrite("createSession", [claude, 10_000n, 50_000n, now + 86_400, [DEMO_SERVICE_ID]]);
    await tc().setBalance({ address: claude, value: parseEther("1") }); // gas, local fork only
    const reg = await api("/api/hosted-session/register", { sessionAddress: claude });
    expect(reg.json).toMatchObject({ runtime: "claude", custody: "hosted" });
  });

  it("ambiguous broadcast -> restart -> no second payment; recovery delivers through the in-process Provider", async () => {
    const n0 = await nonce(claude);
    dropNextSendAck = true;
    const first = await mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/ETH" });
    expect(first.body).toMatchObject({ reasonCode: "broadcast_unknown", doNotSubmitAnotherPayment: true });
    await restart("2"); // a new workerd process: the DO, its agent and caches are gone; SQLite persists
    const other = await mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" });
    expect(other.body).toMatchObject({
      reasonCode: "unresolved_payment_exists",
      requestId: first.body.requestId,
    });
    const rec = await mcp(mcpTok(PAY), "recover_payment", {
      requestId: first.body.requestId,
      txHash: first.body.txHash,
    });
    expect(rec.body.outcome.status).toBe("delivered");
    expect(rec.body.recovered).toBe(true);
    expect(rec.body.audit.settlementEvidence.explorer.status).toBe("agree");
    await restart("2");
    const again = await mcp(mcpTok(PAY), "recover_payment", {
      requestId: first.body.requestId,
      txHash: first.body.txHash,
    });
    expect(again.body.audit).toEqual(rec.body.audit);
    expect(await nonce(claude)).toBe(n0 + 1);
    expect(await spent()).toBe(10_000n);
    expect(outbound.filter((o) => o.host === "backend.test")).toHaveLength(0); // Provider dispatch is in-process
  });

  it("persistent fuse: HOSTED_MAX_SIGNATURES=1 after restart refuses before signing (on-chain budget remains)", async () => {
    await restart("1");
    const n0 = await nonce(claude);
    const r = await mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" });
    expect(r.body).toMatchObject({
      reasonCode: "signature_budget_exhausted",
      transactionState: "not_signed",
    });
    expect(await nonce(claude)).toBe(n0);
    expect(await spent()).toBe(10_000n);
  });

  it("a normal payment in workerd: signed with the H2 boundary, delivered; outbound requests measured", async () => {
    await restart("2");
    const n0 = await nonce(claude);
    outbound = [];
    const t0 = performance.now();
    const r = await mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" });
    const ms = Math.round(performance.now() - t0);
    expect(r.body.outcome.status).toBe("delivered");
    expect(await nonce(claude)).toBe(n0 + 1);
    expect(await spent()).toBe(20_000n);
    const by: Record<string, number> = {};
    outbound = outbound.filter((o) => o.fg); // an alarm may overlap; it has its own budget
    for (const o of outbound) by[`${o.host}:${o.kind}`] = (by[`${o.host}:${o.kind}`] ?? 0) + 1;
    console.info("WORKERD_PAY_OUTBOUND", JSON.stringify({ total: outbound.length, wallMs: ms, by }));
    expect(outbound.filter((o) => o.kind === "UNEXPECTED")).toHaveLength(0);
    // the H2 boundary re-read the vault code for this signature, in the runtime
    expect(by["rpc:eth_getCode"] ?? 0).toBeGreaterThan(0);
  });

  // ------------------------------------------------ Free plan: each invocation measured, <= 45 (< 50)
  it("delayed blocks: pay_and_call returns pending with its ids; recover_payment completes it without re-paying", async () => {
    await restart("10");
    const n0 = await nonce(claude);
    await tc().setAutomine(false);
    await tc().setIntervalMining({ interval: 3 });
    let pay: Awaited<ReturnType<typeof mcp>>;
    try {
      const m = await measured("delayed-blocks pay_and_call", () =>
        mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" }),
      );
      pay = m.r;
      expectPending(pay.body);
      expect(m.count("rpc:eth_sendRawTransaction")).toBe(1);
      const early = await measured("delayed-blocks recover (not final yet)", () => recover(pay.body));
      expectPending(early.r.body, pay.body);
      expectNoNewPayment(early);
    } finally {
      await tc().setIntervalMining({ interval: 0 });
      await tc().setAutomine(true);
    }
    await tc().mine({ blocks: 80 });
    const done = await measured("delayed-blocks recover (final)", () => recover(pay.body));
    expect(done.r.body.outcome.status).toBe("delivered");
    expectNoNewPayment(done);
    expect(await nonce(claude)).toBe(n0 + 1);
    expect(await spent()).toBe(30_000n);
  });

  it("delayed explorer evidence: pending (evidence), recovered once the explorer indexes the tx", async () => {
    const n0 = await nonce(claude);
    explorerHold = true;
    let pay: Awaited<ReturnType<typeof mcp>>;
    try {
      const m = await measured("explorer-delayed pay_and_call", () =>
        mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" }),
      );
      pay = m.r;
      await tc().mine({ blocks: 80 });
      if (pay.body.outcome?.status !== "delivered") {
        expectPending(pay.body);
        const early = await measured("explorer-delayed recover (still lagging)", () => recover(pay.body));
        expectPending(early.r.body, pay.body);
        expectNoNewPayment(early);
      }
    } finally {
      explorerHold = false;
    }
    expect(pay.body.outcome?.status).not.toBe("delivered"); // evidence is mandatory, never skipped
    const done = await measured("explorer-delayed recover (indexed)", () => recover(pay.body));
    expect(done.r.body.outcome.status).toBe("delivered");
    expect(done.r.body.audit.settlementEvidence.explorer.status).toBe("agree");
    expectNoNewPayment(done);
    expect(await nonce(claude)).toBe(n0 + 1);
    expect(await spent()).toBe(40_000n);
  });

  it("RPC failures after broadcast (viem retries included): pending with ids; recovery completes it", async () => {
    await restart("10"); // cold JWKS and a fresh agent
    const n0 = await nonce(claude);
    broadcastSeen = false;
    rpcFault = (_m, after) => after;
    let pay: Awaited<ReturnType<typeof mcp>>;
    try {
      const m = await measured("rpc-fail-after-broadcast pay_and_call (cold JWKS)", () =>
        mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/BTC" }),
      );
      pay = m.r;
      if (process.env.PM_WORKERD_SEQ) console.info("WORKERD_BODY", m.r.status, JSON.stringify(m.r.body));
      expect(m.count("jwks:jwks")).toBe(1);
      expectPending(pay.body);
      // RPC still down: the per-request on-chain session check cannot run -> 503 retry, nothing else happens
      const early = await measured("rpc-failing recover", () => recover(pay.body));
      expect(early.r).toMatchObject({ status: 503, body: { error: "temporarily_unavailable" } });
      expectNoNewPayment(early);
    } finally {
      rpcFault = undefined;
    }
    await tc().mine({ blocks: 80 });
    const done = await measured("rpc-recovered recover", () => recover(pay.body));
    expect(done.r.body.outcome.status).toBe("delivered");
    expectNoNewPayment(done);
    expect(await nonce(claude)).toBe(n0 + 1);
    expect(await spent()).toBe(50_000n);
  });

  it("RPC failing before signing: refused not_signed within the budget, nothing paid", async () => {
    const n0 = await nonce(claude);
    rpcFault = (m) => m === "eth_estimateGas" || m === "eth_getTransactionCount";
    try {
      const m = await measured("rpc-fail-before-sign pay_and_call", () =>
        mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/ETH" }),
      );
      expect(m.r.body.transactionState).toBe("not_signed");
      expect(m.count("rpc:eth_sendRawTransaction")).toBe(0);
    } finally {
      rpcFault = undefined;
    }
    expect(await nonce(claude)).toBe(n0);
    console.info("WORKERD_BUDGET_TABLE", JSON.stringify(table));
  });

  it("over the on-chain session cap: refused before signing; outbound requests measured", async () => {
    const n0 = await nonce(claude);
    outbound = [];
    const r = await mcp(mcpTok(PAY), "pay_and_call", { resource: "/v1/market-data/SOL" });
    expect(r.body.transactionState).toBe("not_signed");
    expect(await nonce(claude)).toBe(n0);
    console.info("WORKERD_REFUSE_OUTBOUND", JSON.stringify({ total: outbound.length }));
  });

  // ------------------------------------------------ the budget wrapper does not regress existing endpoints
  it("existing read endpoints (read-only MCP, Dashboard /ops, Tenant API, Provider quote) stay within the budget", async () => {
    const READ = "openid proofmeter.read";
    for (const [name, args] of [
      ["list_services", {}],
      ["get_budget", {}],
      ["get_receipts", { limit: 50 }],
    ] as const) {
      const m = await measured(`read-only MCP ${name}`, () => mcp(mcpTok(READ), name, args));
      expect(m.r.status).toBe(200);
      expect(m.r.body.error).toBeUndefined();
    }
    for (const path of [
      "/api/me",
      "/api/codex-descriptor",
      "/api/approvals",
      "/ops/overview",
      "/ops/sessions",
      "/ops/receipts",
      "/ops/summaries",
      "/ops/visuals",
      "/ops/timeline",
    ]) {
      const m = await measured(`GET ${path}`, () => api(path));
      expect(m.r.status, path).toBeLessThan(500);
    }
    fg++;
    const q = await measured("Provider 402 quote", () =>
      (mf as Worker).fetch("https://backend.test/v1/market-data/ETH").finally(() => fg--),
    );
    expect(q.r.status).toBeLessThan(500);
    console.info("WORKERD_BUDGET_TABLE", JSON.stringify(table));
  });

  // ------------------------------------------------ background alarm: missed alarms + delayed RPC
  it("alarm catch-up after 400 missed blocks with slow RPC: every alarm <= 40 requests, index reaches the head", async () => {
    await restart("10", "10"); // normal period 10 s; catch-up alarms come after 2 s
    await tc().mine({ blocks: 400 });
    rpcLatencyMs = 150;
    outbound = [];
    const t0 = Date.now();
    try {
      // poll the index only between alarms (no background call for 1.5 s), so polls never mix with an alarm
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        if (Date.now() - t0 > 280_000) throw new Error("index catch-up did not finish");
        const last = outbound.filter((o) => !o.fg).at(-1)?.at;
        if (last === undefined || Date.now() - last < 1_500) continue;
        const head = await pub().getBlockNumber();
        const r = await mcp(mcpTok("openid proofmeter.read"), "get_receipts", { limit: 1 });
        const through = r.body.receiptIndex?.indexedThroughBlock;
        if (through && head - BigInt(through) <= 30n) break;
      }
    } finally {
      rpcLatencyMs = 0;
    }
    const bg = outbound.filter((o) => !o.fg);
    const alarms: Out[][] = [];
    for (const o of bg) {
      const cur = alarms.at(-1);
      if (cur && o.at - (cur.at(-1) as Out).at < 1_000) cur.push(o);
      else alarms.push([o]);
    }
    const sizes = alarms.map((a) => a.length);
    console.info(
      "WORKERD_ALARMS",
      JSON.stringify({ alarms: sizes.length, max: Math.max(...sizes), sizes, ms: Date.now() - t0 }),
    );
    expect(bg.filter((o) => o.kind === "UNEXPECTED")).toHaveLength(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(40);
    expect(sizes.length).toBeGreaterThan(1); // the gap was caught up over several bounded alarms
  }, 300_000);

  // ------------------------------------------------ deep reorg under the alarm budget, with a restart
  it("a reorg deeper than one alarm can search: every alarm <= 40, survives a restart, equals a full rebuild", async () => {
    await restart("10", "10");
    const timeline = async () =>
      ((await api("/ops/timeline")).json.entries as Array<{ type: string }> | undefined)?.some(
        (e) => e.type === "revocation",
      ) ?? false;
    const until = async (what: string, ok: () => Promise<boolean>) => {
      const t0 = Date.now();
      for (;;) {
        await new Promise((r) => setTimeout(r, 1_000));
        const last = outbound.filter((o) => !o.fg).at(-1)?.at;
        if (last !== undefined && Date.now() - last < 1_500) continue; // only between alarms
        if (await ok()) return;
        if (Date.now() - t0 > 200_000) throw new Error(`timed out: ${what}`);
      }
    };
    expect(await timeline()).toBe(false);
    const s = (await tc().snapshot()) as Hex;
    // the orphan branch: the Owner revokes the session, and ~150 more blocks are indexed on top of it
    await ownerWrite("revokeSession", [claude]);
    await tc().mine({ blocks: 150 });
    outbound = [];
    await until("orphan branch indexed", timeline);
    // reorg: the canonical chain forks below all of that; ~150 retained hashes must be searched downwards
    await tc().revert({ id: s });
    await ownerWrite("setVelocity", [1_000_000n, 3601n]); // a different first block on the new branch
    await tc().mine({ blocks: 220 });
    outbound = [];
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 7_000)); // a few bounded search alarms
    await restart("10", "10"); // a new process part-way through the search
    const head = await pub().getBlockNumber();
    await until("reorg repaired and caught up", async () => {
      if (await timeline()) return false;
      const r = await mcp(mcpTok("openid proofmeter.read"), "get_receipts", { limit: 50 });
      const through = r.body.receiptIndex?.indexedThroughBlock;
      return !!through && head - BigInt(through) <= 6n;
    });
    const bg = outbound.filter((o) => !o.fg);
    const alarms: Out[][] = [];
    for (const o of bg) {
      const cur = alarms.at(-1);
      if (cur && o.at - (cur.at(-1) as Out).at < 1_000) cur.push(o);
      else alarms.push([o]);
    }
    const sizes = alarms.map((a) => a.length);
    console.info(
      "WORKERD_REORG_ALARMS",
      JSON.stringify({ alarms: sizes.length, max: Math.max(...sizes), sizes, ms: Date.now() - t0 }),
    );
    expect(Math.max(...sizes)).toBeLessThanOrEqual(40);
    expect(sizes.length).toBeGreaterThan(2);
    // equals a full rebuild of the same vault from the same chain (same options as the backend)
    const refDir = mkdtempSync(join(tmpdir(), "pm-ref-"));
    try {
      const ref = new VaultIndexers({
        dir: refDir,
        cfg: { ...AEVUM_TESTNET, rpcUrl: anvilUrl },
        client: pub() as never,
        indexer: { confirmations: 6n },
      }).get(vault, deployBlock);
      await ref.sync();
      const mine = (await mcp(mcpTok("openid proofmeter.read"), "get_receipts", { limit: 50 })).body;
      expect(BigInt(mine.receiptIndex.indexedThroughBlock)).toBe(ref.checkpoint());
      expect(mine.receipts.map((x: { txHash: string }) => x.txHash.toLowerCase()).sort()).toEqual(
        ref
          .receipts()
          .filter((x) => x.session.toLowerCase() === claude.toLowerCase())
          .map((x) => x.txHash.toLowerCase())
          .sort(),
      );
      expect(ref.events("SessionKeyRevoked")).toHaveLength(0);
      expect(await timeline()).toBe(false);
    } finally {
      rmSync(refDir, { recursive: true, force: true });
    }
  }, 400_000);
});
