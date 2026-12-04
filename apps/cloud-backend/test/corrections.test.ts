// PR #41 final corrections: (1) quote-retention sweep on the Durable Object alarm; (2) bounded body reading.
import { DEMO_SERVICE_ID, type NetworkConfig } from "@proofmeter/shared";
import type { PublicClient } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildProviderApp, PROVIDER_LIMIT_DEFAULTS } from "../../../packages/provider-api/src/app.js";
import { QuoteStore } from "../../../packages/provider-api/src/store.js";
import { buildTenantApi } from "../../../packages/tenant/src/api.js";
import type { VaultIndexers } from "../../../packages/tenant/src/indexers.js";
import { TenantRegistry } from "../../../packages/tenant/src/registry.js";
import { readBodyCapped } from "../src/body.js";
import { handleRequest } from "../src/handle.js";
import { alarmPeriodMs, runMaintenance } from "../src/maintenance.js";
import type { FastifyShim } from "../src/shims/fastify.js";

const CFG = {
  name: "local",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:1",
  token: "0x3333333333333333333333333333333333333333",
  tokenDecimals: 6,
  vault: "0x4444444444444444444444444444444444444444",
  registry: "0x5555555555555555555555555555555555555555",
  deploymentBlock: 0n,
} as unknown as NetworkConfig;
const client = { readContract: async () => ["0x1", "0x2", 1000n, 1, true] } as unknown as PublicClient;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("1. quote-retention sweep runs from the Durable Object alarm", () => {
  it('sweepScheduler "host": no timer is created; the host sweep applies the unchanged retention policy', async () => {
    const setI = vi.spyOn(globalThis, "setInterval");
    let t = Date.UTC(2026, 11, 10);
    const path = "/virtual/sweep/host/provider.sqlite";
    const app = buildProviderApp({
      cfg: CFG,
      publicClient: client,
      serviceId: DEMO_SERVICE_ID,
      dbPath: path,
      now: () => t,
      sweepScheduler: "host",
    }) as unknown as FastifyShim & { proofmeterSweepQuotes: () => number };
    expect(setI).not.toHaveBeenCalled();
    const s = new QuoteStore(path);
    const base = { resource: "/r", serviceId: "0x01", amountRaw: "1", serviceVersion: 1, payee: "0x02" };
    const old = new Date(t - PROVIDER_LIMIT_DEFAULTS.quoteRetentionSec * 1000 - 1).toISOString();
    s.insert({ ...base, requestId: "0xstale", issuedAt: old });
    s.insert({ ...base, requestId: "0xpaid", issuedAt: old });
    s.markPaymentSeen("0xpaid", old);
    s.insert({ ...base, requestId: "0xdelivered", issuedAt: old });
    s.markDelivered("0xdelivered", `0x${"d".repeat(64)}`, old, "{}");
    s.insert({ ...base, requestId: "0xfresh", issuedAt: new Date(t).toISOString() });
    expect(app.proofmeterSweepQuotes()).toBe(1);
    expect(s.get("0xstale")).toBeUndefined();
    for (const id of ["0xpaid", "0xdelivered", "0xfresh"]) expect(s.get(id)).toBeDefined();
    t += 1;
    await app.close();
  });

  it("default (Node services): unchanged, the app's own interval at sweepIntervalMs", async () => {
    const setI = vi.spyOn(globalThis, "setInterval");
    const app = buildProviderApp({
      cfg: CFG,
      publicClient: client,
      serviceId: DEMO_SERVICE_ID,
      dbPath: "/virtual/sweep/node/provider.sqlite",
    });
    expect(setI).toHaveBeenCalledWith(expect.any(Function), PROVIDER_LIMIT_DEFAULTS.sweepIntervalMs);
    await app.close();
  });

  it("the alarm period never exceeds the sweep interval (the build-time retention invariant holds)", () => {
    const sweep = PROVIDER_LIMIT_DEFAULTS.sweepIntervalMs;
    expect(alarmPeriodMs(30, sweep)).toBe(30_000);
    expect(alarmPeriodMs(600, sweep)).toBe(sweep);
    expect(alarmPeriodMs(Number.NaN, sweep)).toBe(30_000);
  });

  it("sweep and sync are independent: one failing never skips the other", async () => {
    const sweep = vi.fn(() => 3);
    const r1 = await runMaintenance({ sweep, sync: async () => Promise.reject(new Error("rpc down")) });
    expect(r1).toEqual({ swept: 3, syncError: "rpc down" });
    const sync = vi.fn(async () => {});
    const r2 = await runMaintenance({
      sweep: () => {
        throw new Error("locked");
      },
      sync,
    });
    expect(r2).toEqual({ sweepError: "locked" });
    expect(sync).toHaveBeenCalledOnce();
  });
});

describe("2. request bodies are never buffered beyond the app's bodyLimit", () => {
  const counting = (chunks: number, size: number) => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= chunks) return c.close();
        pulled++;
        c.enqueue(new Uint8Array(size).fill(97));
      },
    });
    return { stream, pulled: () => pulled };
  };

  it("declared Content-Length above the limit: refused without reading a byte", async () => {
    const s = counting(1000, 1024);
    const req = new Request("https://x/api/echo", {
      method: "POST",
      body: s.stream,
      headers: { "content-length": String(1000 * 1024) },
      duplex: "half",
    } as RequestInit);
    expect(await readBodyCapped(req, 16 * 1024)).toEqual({ tooLarge: true });
    expect(s.pulled()).toBeLessThanOrEqual(1); // the stream may prime one chunk; it is never drained
  });

  it("streamed body without Content-Length: reading stops as soon as the limit is passed", async () => {
    const s = counting(1000, 1024);
    const req = new Request("https://x/api/echo", {
      method: "POST",
      body: s.stream,
      duplex: "half",
    } as RequestInit);
    expect(await readBodyCapped(req, 16 * 1024)).toEqual({ tooLarge: true });
    expect(s.pulled()).toBeLessThanOrEqual(18); // 17 chunks to pass 16 KiB (+1 possibly in flight), never 1000
  });

  it("within the limit (and exactly at it): the full body; GET has none", async () => {
    const ok = await readBodyCapped(
      new Request("https://x/a", { method: "POST", body: "a".repeat(16 * 1024) }),
      16 * 1024,
    );
    expect(ok).toEqual({ body: "a".repeat(16 * 1024), tooLarge: false });
    expect(await readBodyCapped(new Request("https://x/a"), 10)).toEqual({ tooLarge: false });
  });

  describe("semantics through the Tenant API are unchanged", () => {
    const ISS = "https://tenant.auth0.test/";
    const AUD = "https://api.proofmeter.test";
    const DASH = "https://proofmeter.egpivo.dev";
    let token: string;
    let app: FastifyShim;
    beforeAll(async () => {
      // RS256 test token with WebCrypto (no extra dependency); jose accepts a key-returning JWKS function
      const kp = (await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const b64u = (b: ArrayBuffer | Uint8Array) =>
        Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const head = b64u(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })));
      const body = b64u(
        new TextEncoder().encode(
          JSON.stringify({ iss: ISS, aud: AUD, sub: "auth0|alice", iat: now, exp: now + 600 }),
        ),
      );
      const sig = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        kp.privateKey,
        new TextEncoder().encode(`${head}.${body}`),
      );
      token = `${head}.${body}.${b64u(sig)}`;
      const jwks = (async () => kp.publicKey) as never;
      app = buildTenantApi({
        registry: new TenantRegistry("/virtual/body/tenants.sqlite"),
        auth: { issuer: ISS, audience: AUD, jwks },
        siwe: { domain: "proofmeter.egpivo.dev", uri: DASH, chainId: 44005 },
        cfg: { chainId: 44005 } as NetworkConfig,
        client: {} as PublicClient,
        indexers: {} as VaultIndexers,
        expectationFor: () => {
          throw new Error("unused");
        },
        corsOrigins: [DASH],
        trustProxy: ["127.0.0.1"],
      }) as unknown as FastifyShim;
    });
    const big = () => JSON.stringify({ deployTx: "x".repeat(20 * 1024) });
    const post = (headers: Record<string, string>) =>
      handleRequest(
        app,
        new Request("https://b/api/onboarding/vault", {
          method: "POST",
          body: big(),
          headers: { "content-type": "application/json", ...headers },
        }),
        "127.0.0.1",
      );

    it("oversized + no token → 401 (authentication still runs first, as with Fastify)", async () => {
      const r = await post({});
      expect(r.status).toBe(401);
    });
    it("oversized + valid token → 413 payload_too_large from the app's own error handler", async () => {
      const r = await post({ authorization: `Bearer ${token}` });
      expect(r.status).toBe(413);
      expect(await r.json()).toEqual({ error: "payload_too_large" });
    });
    it("oversized from the approved origin keeps the CORS headers; other origins are still 403", async () => {
      const ok = await post({ authorization: `Bearer ${token}`, origin: DASH });
      expect(ok.status).toBe(413);
      expect(ok.headers.get("access-control-allow-origin")).toBe(DASH);
      const bad = await post({ authorization: `Bearer ${token}`, origin: "https://evil.example" });
      expect(bad.status).toBe(403);
    });
    it("a normal-size body is unaffected", async () => {
      const r = await handleRequest(
        app,
        new Request("https://b/api/onboarding/owner-challenge", {
          method: "POST",
          body: JSON.stringify({ ownerAddress: "0x0000000000000000000000000000000000000001" }),
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        }),
        "127.0.0.1",
      );
      expect(r.status).toBe(200);
    });
  });
});
