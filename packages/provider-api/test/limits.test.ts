import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEMO_SERVICE_ID,
  FixedWindowLimiter,
  type NetworkConfig,
  PAYMENT_HEADERS,
  parseTrustedProxies,
} from "@proofmeter/shared";
import type { FastifyInstance } from "fastify";
import type { PublicClient } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProviderApp, type ProviderLimits } from "../src/app.js";
import { QuoteStore } from "../src/store.js";

const PROVIDER = "0x1111111111111111111111111111111111111111";
const PAYEE = "0x2222222222222222222222222222222222222222";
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

let dir: string;
let app: FastifyInstance | undefined;
let rpcCalls = 0;
let t = 1_700_000_000_000;
const clock = () => t;

const okClient = () =>
  ({
    readContract: async () => {
      rpcCalls++;
      return [PROVIDER, PAYEE, 1000n, 1, true];
    },
  }) as unknown as PublicClient;
const hangingClient = () =>
  ({
    readContract: () => {
      rpcCalls++;
      return new Promise(() => {});
    },
  }) as unknown as PublicClient;

function build(limits: Partial<ProviderLimits>, client = okClient(), trustProxy: string[] | false = false) {
  app = buildProviderApp({
    cfg: CFG,
    publicClient: client,
    serviceId: DEMO_SERVICE_ID,
    dbPath: join(dir, "provider.sqlite"),
    limits,
    trustProxy,
    now: clock,
  });
  return app;
}
const quote = (a: FastifyInstance, ip: string, headers: Record<string, string> = {}) =>
  a.inject({ method: "GET", url: "/v1/market-data/ETH", remoteAddress: ip, headers });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-limits-"));
  rpcCalls = 0;
  t = 1_700_000_000_000;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("P2 quote rate limiting", () => {
  it("serves quotes within the per-IP limit", async () => {
    const a = build({ quotePerIp: 3 });
    for (let i = 0; i < 3; i++) expect((await quote(a, "198.51.100.1")).statusCode).toBe(402);
    expect(rpcCalls).toBe(3);
  });

  it("refuses requests over the per-IP limit with 429 BEFORE any RPC or SQLite work", async () => {
    const a = build({ quotePerIp: 2 });
    await quote(a, "198.51.100.1");
    await quote(a, "198.51.100.1");
    const r = await quote(a, "198.51.100.1");
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toBe("rate_limited");
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect(rpcCalls).toBe(2);
    const store = new QuoteStore(join(dir, "provider.sqlite"));
    expect(store.count()).toBe(2);
    store.close();
    // another client is unaffected, and the window resets
    expect((await quote(a, "198.51.100.2")).statusCode).toBe(402);
    t += 60_000;
    expect((await quote(a, "198.51.100.1")).statusCode).toBe(402);
  });

  it("ignores a spoofed X-Forwarded-For when no proxy is trusted", async () => {
    const a = build({ quotePerIp: 1 });
    expect((await quote(a, "198.51.100.7", { "x-forwarded-for": "203.0.113.1" })).statusCode).toBe(402);
    // a fresh forwarded address does not buy a fresh bucket: the socket peer is what counts
    const r = await quote(a, "198.51.100.7", { "x-forwarded-for": "203.0.113.2" });
    expect(r.statusCode).toBe(429);
  });

  it("honours X-Forwarded-For only from an explicitly trusted proxy", async () => {
    const a = build({ quotePerIp: 1 }, okClient(), ["10.0.0.5"]);
    expect((await quote(a, "10.0.0.5", { "x-forwarded-for": "203.0.113.1" })).statusCode).toBe(402);
    expect((await quote(a, "10.0.0.5", { "x-forwarded-for": "203.0.113.2" })).statusCode).toBe(402);
    expect((await quote(a, "10.0.0.5", { "x-forwarded-for": "203.0.113.1" })).statusCode).toBe(429);
    // an untrusted peer forging the header is limited on its own address
    expect((await quote(a, "198.51.100.9", { "x-forwarded-for": "203.0.113.3" })).statusCode).toBe(402);
    expect((await quote(a, "198.51.100.9", { "x-forwarded-for": "203.0.113.4" })).statusCode).toBe(429);
  });

  it("applies global backpressure across clients (503, retryable)", async () => {
    const a = build({ quotePerIp: 10, quoteGlobal: 3 });
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"])
      expect((await quote(a, ip)).statusCode).toBe(402);
    const r = await quote(a, "198.51.100.4");
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("provider_busy");
    expect(rpcCalls).toBe(3);
  });

  it("claim requests over the limit are answered 503 (never 4xx: the agent must retry, not re-pay)", async () => {
    const a = build({ claimPerIp: 1 });
    const h = {
      [PAYMENT_HEADERS.requestId]: `0x${"1".repeat(64)}`,
      [PAYMENT_HEADERS.txHash]: `0x${"2".repeat(64)}`,
    };
    expect((await quote(a, "198.51.100.1", h)).statusCode).toBe(400); // unknown_request_id: within limit
    const r = await quote(a, "198.51.100.1", h);
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("provider_busy");
  });
});

/** An RPC client whose calls stay open until the test settles them. */
function deferredClient() {
  const open: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  let auto = false;
  const call = () => {
    rpcCalls++;
    if (auto) return Promise.resolve([PROVIDER, PAYEE, 1000n, 1, true]);
    return new Promise((resolve, reject) => open.push({ resolve, reject }));
  };
  return {
    client: { readContract: call, getChainId: call } as unknown as PublicClient,
    open,
    settleAll: (how: "resolve" | "reject" = "resolve") => {
      for (const p of open.splice(0))
        how === "resolve" ? p.resolve([PROVIDER, PAYEE, 1000n, 1, true]) : p.reject(new Error("rpc down"));
    },
    setAuto: () => {
      auto = true;
    },
  };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("P2 permit lifecycle: a permit is held until the RPC really settles", () => {
  it("normal completion releases the permit", async () => {
    const a = build({ concurrency: 1 });
    expect((await quote(a, "198.51.100.1")).statusCode).toBe(402);
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(0);
    expect((await quote(a, "198.51.100.2")).statusCode).toBe(402);
  });

  it("an RPC timeout answers 503 rpc_timeout but the still-running call keeps its permit", async () => {
    const d = deferredClient();
    const a = build({ concurrency: 1, rpcTimeoutMs: 30 }, d.client);
    const r = await quote(a, "198.51.100.1");
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("rpc_timeout");
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(1); // response sent, RPC still open: not released
    const busy = await quote(a, "198.51.100.2");
    expect(busy.json().error).toBe("provider_busy");
    expect(rpcCalls).toBe(1); // the bound held: no second RPC started
  });

  it("the permit is released when the underlying call eventually settles (resolve or reject)", async () => {
    const d = deferredClient();
    const a = build({ concurrency: 1, rpcTimeoutMs: 30 }, d.client);
    await quote(a, "198.51.100.1");
    d.settleAll("resolve");
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(0);
    await quote(a, "198.51.100.2");
    d.settleAll("reject");
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(0);
    d.setAuto();
    expect((await quote(a, "198.51.100.3")).statusCode).toBe(402);
  });

  it("a never-resolving call keeps its permit: capacity is not silently recovered", async () => {
    const d = deferredClient();
    const a = build({ concurrency: 2, rpcTimeoutMs: 20 }, d.client);
    await Promise.all([quote(a, "198.51.100.1"), quote(a, "198.51.100.2")]);
    await new Promise((r) => setTimeout(r, 200));
    expect(a.proofmeterPermitsInUse()).toBe(2);
    for (let i = 3; i < 8; i++)
      expect((await quote(a, `198.51.100.${i}`)).json().error).toBe("provider_busy");
    expect(rpcCalls).toBe(2);
  });

  it("concurrent claims cannot bypass the RPC concurrency bound", async () => {
    // issue five real quotes first (fast RPC), then claim them against a hanging RPC
    const db = join(dir, "provider.sqlite");
    const first = build({ quotePerIp: 100 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await quote(first, "198.51.100.1")).json().requirement.requestId);
    await first.close();
    app = undefined;
    rpcCalls = 0;
    const d = deferredClient();
    const a = buildProviderApp({
      cfg: CFG,
      publicClient: d.client,
      serviceId: DEMO_SERVICE_ID,
      dbPath: db,
      limits: { concurrency: 2, rpcTimeoutMs: 30 },
      now: clock,
    });
    app = a;
    const claim = (id: string) =>
      quote(a, "198.51.100.9", {
        [PAYMENT_HEADERS.requestId]: id,
        [PAYMENT_HEADERS.txHash]: `0x${"2".repeat(64)}`,
      });
    const rs = await Promise.all(ids.map(claim));
    const codes = rs.map((r) => `${r.statusCode}:${r.json().error}`).sort();
    expect(codes).toEqual([
      "502:verification_unavailable",
      "502:verification_unavailable",
      "503:provider_busy",
      "503:provider_busy",
      "503:provider_busy",
    ]);
    expect(rpcCalls).toBe(2);
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(2); // both verifications still running after their 502s
    expect((await claim(ids[0] as string)).statusCode).toBe(503); // still bounded
    expect(rpcCalls).toBe(2);
    d.settleAll("reject");
    await tick();
    expect(a.proofmeterPermitsInUse()).toBe(0);
  });

  it("times out a hanging RPC with 503 rpc_timeout and issues no quote", async () => {
    const a = build({ rpcTimeoutMs: 50 }, hangingClient());
    const r = await quote(a, "198.51.100.1");
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("rpc_timeout");
    const store = new QuoteStore(join(dir, "provider.sqlite"));
    expect(store.count()).toBe(0);
    store.close();
  });
});

describe("P2 claim RPC timeout", () => {
  it("a hanging verification RPC answers 502 verification_unavailable (retryable), never a 4xx", async () => {
    const client = {
      readContract: async () => [PROVIDER, PAYEE, 1000n, 1, true],
      getChainId: () => new Promise(() => {}),
    } as unknown as PublicClient;
    const a = build({ rpcTimeoutMs: 50 }, client);
    const q = await quote(a, "198.51.100.1");
    const requestId = q.json().requirement.requestId as string;
    const r = await quote(a, "198.51.100.1", {
      [PAYMENT_HEADERS.requestId]: requestId,
      [PAYMENT_HEADERS.txHash]: `0x${"2".repeat(64)}`,
    });
    expect(r.json()).toMatchObject({ error: "verification_unavailable" });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe("verification_unavailable");
    expect(r.json().transactionState).toBe("pending");
  });
});

describe("P2 quote retention", () => {
  it("deletes only stale, unclaimed, never-paid quotes, in bounded batches", async () => {
    const a = build({
      quotePerIp: 100,
      quoteGlobal: 6,
      sweepIntervalMs: 10_000,
      quoteRetentionSec: 3600,
      sweepBatch: 2,
    });
    for (let i = 0; i < 5; i++) await quote(a, "198.51.100.1");
    const s = new QuoteStore(join(dir, "provider.sqlite"));
    const rows = s.db.prepare("SELECT request_id FROM quotes ORDER BY rowid").all() as {
      request_id: string;
    }[];
    const [paidHeld, delivered] = rows.map((r) => r.request_id);
    s.markPaymentSeen(paidHeld as string, new Date(t).toISOString()); // verified payment, still issued (e.g. H5 pending)
    s.markDelivered(delivered as string, `0x${"a".repeat(64)}`, new Date(t).toISOString(), "{}");
    // nothing is stale yet
    expect(a.proofmeterSweepQuotes()).toBe(0);
    t += 3601_000;
    // a fresh quote issued now is not stale
    await quote(a, "198.51.100.2");
    expect(a.proofmeterSweepQuotes()).toBe(2); // bounded: batch of 2
    expect(a.proofmeterSweepQuotes()).toBe(1);
    expect(a.proofmeterSweepQuotes()).toBe(0);
    const left = s.db.prepare("SELECT request_id FROM quotes").all() as { request_id: string }[];
    const ids = left.map((r) => r.request_id);
    expect(ids).toContain(paidHeld);
    expect(ids).toContain(delivered);
    expect(s.get(paidHeld as string)?.status).toBe("issued");
    expect(s.get(delivered as string)?.status).toBe("delivered");
    expect(left).toHaveLength(3);
    s.close();
  });

  it("keeps growth bounded under repeated quoting", async () => {
    const a = build({ quotePerIp: 1000, quoteGlobal: 1000, quoteRetentionSec: 60, sweepBatch: 2000 });
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 50; i++) await quote(a, `198.51.100.${(i % 200) + 1}`);
      t += 61_000;
      a.proofmeterSweepQuotes();
    }
    const s = new QuoteStore(join(dir, "provider.sqlite"));
    expect(s.count()).toBe(0);
    s.close();
  });
});

describe("P2 retention: Owner defaults and sustained load", () => {
  it("uses the Owner-decided defaults", async () => {
    const { PROVIDER_LIMIT_DEFAULTS: D } = await import("../src/app.js");
    expect(D.quoteRetentionSec).toBe(7 * 86_400);
    expect(D.quoteGlobal).toBe(60);
    expect(D.windowMs).toBe(60_000);
    expect(D.sweepBatch).toBe(500);
    expect(D.sweepIntervalMs).toBe(60_000);
    // maximum ingestion per sweep interval (60) is below cleanup throughput (500)
    expect((D.quoteGlobal * D.sweepIntervalMs) / D.windowMs).toBeLessThan(D.sweepBatch);
  });

  it("refuses a configuration whose cleanup cannot keep up with ingestion", () => {
    expect(() => build({ quoteGlobal: 600, sweepBatch: 500 })).toThrow(/cannot keep up/);
    expect(() => build({ quoteGlobal: 60, sweepIntervalMs: 600_000, sweepBatch: 500 })).toThrow(
      /cannot keep up/,
    );
  });

  it("app level: at the global cap for 90 simulated minutes, cleanup keeps the table bounded", async () => {
    const a = build({ quotePerIp: 100_000, quoteGlobal: 60, quoteRetentionSec: 30 * 60, sweepBatch: 500 });
    let maxRows = 0;
    for (let minute = 0; minute < 90; minute++) {
      let accepted = 0;
      for (let i = 0; i < 61; i++)
        if ((await quote(a, `198.51.${minute % 250}.${i + 1}`)).statusCode === 402) accepted++;
      expect(accepted).toBe(60); // the 61st hits global backpressure
      t += 60_000;
      const deleted = a.proofmeterSweepQuotes();
      expect(deleted).toBeLessThanOrEqual(500);
      const s = new QuoteStore(join(dir, "provider.sqlite"));
      maxRows = Math.max(maxRows, s.count());
      s.close();
    }
    // retention window (30 min) x 60/min, plus at most one minute in flight
    expect(maxRows).toBeLessThanOrEqual(30 * 60 + 60);
  }, 120_000);

  it("store level: 8 days at 60 quotes/min with the 7-day retention reaches a steady state; kept rows survive", () => {
    const s = new QuoteStore(join(dir, "sustained.sqlite"));
    const ins = s.db.prepare(
      `INSERT INTO quotes (request_id, resource, service_id, amount_raw, service_version, payee, issued_at, status)
       VALUES (?, '/v1/market-data/ETH', '0x01', '1000', 1, '0x02', ?, 'issued')`,
    );
    const t0 = Date.UTC(2026, 11, 1);
    const minutes = 8 * 1440;
    const retentionMs = 7 * 86_400_000;
    let n = 0;
    let maxDeleted = 0;
    let rowsAtEnd = 0;
    // one verified-paid and one delivered quote, issued at the very start: they must never be purged
    s.insert({
      requestId: "0xpaid",
      resource: "/r",
      serviceId: "0x01",
      amountRaw: "1",
      serviceVersion: 1,
      payee: "0x02",
      issuedAt: new Date(t0).toISOString(),
    });
    s.markPaymentSeen("0xpaid", new Date(t0).toISOString());
    s.insert({
      requestId: "0xdelivered",
      resource: "/r",
      serviceId: "0x01",
      amountRaw: "1",
      serviceVersion: 1,
      payee: "0x02",
      issuedAt: new Date(t0).toISOString(),
    });
    s.markDelivered("0xdelivered", `0x${"d".repeat(64)}`, new Date(t0).toISOString(), "{}");
    for (let m = 0; m < minutes; m++) {
      const now = t0 + m * 60_000;
      s.db.exec("BEGIN");
      for (let i = 0; i < 60; i++) ins.run(`q${n++}`, new Date(now + i * 1000).toISOString());
      s.db.exec("COMMIT");
      const deleted = s.purgeStaleIssued(new Date(now + 60_000 - retentionMs).toISOString(), 500);
      maxDeleted = Math.max(maxDeleted, deleted);
    }
    rowsAtEnd = s.count();
    expect(maxDeleted).toBeLessThanOrEqual(60); // sweeps keep pace with ingestion, far below the 500 batch
    // 7 days x 1440 x 60 live quotes, plus the two protected ones
    expect(rowsAtEnd).toBeLessThanOrEqual(7 * 1440 * 60 + 60 + 2);
    expect(rowsAtEnd).toBeGreaterThanOrEqual(7 * 1440 * 60 - 60);
    expect(s.get("0xpaid")?.status).toBe("issued");
    expect(s.get("0xdelivered")?.status).toBe("delivered");
    s.close();
  }, 120_000);
});

describe("limiter primitives", () => {
  it("keeps tracked keys bounded", () => {
    const l = new FixedWindowLimiter({ limit: 1, windowMs: 60_000, maxKeys: 100, now: clock });
    for (let i = 0; i < 1000; i++) l.hit(`k${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
  });
  it("refuses wildcard or malformed trusted-proxy lists", () => {
    expect(parseTrustedProxies(undefined)).toBe(false);
    expect(parseTrustedProxies("")).toBe(false);
    expect(parseTrustedProxies("10.0.0.5, 10.1.0.0/16")).toEqual(["10.0.0.5", "10.1.0.0/16"]);
    expect(() => parseTrustedProxies("*")).toThrow();
    expect(() => parseTrustedProxies("0.0.0.0/0")).toThrow();
    expect(() => parseTrustedProxies("proxy.example")).toThrow();
  });
});
