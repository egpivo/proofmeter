// Proves the acceptance run really uses the cloud adapters, and pins the Durable Object storage rules.
import { describe, expect, it } from "vitest";
import { QuoteStore } from "../../../packages/provider-api/src/store.js";
import { atomic } from "../../../packages/shared/src/sqlite-tx.js";
import { buildTenantApi } from "../../../packages/tenant/src/api.js";
import { TenantRegistry } from "../../../packages/tenant/src/registry.js";
import { FastifyShim } from "../src/shims/fastify.js";
import { DatabaseSync as ShimDb } from "../src/shims/sqlite.js";

describe("acceptance wiring", () => {
  it("backend package source runs on the shim DatabaseSync and Fastify adapter", () => {
    const reg = new TenantRegistry("/virtual/a/tenants.sqlite");
    expect((reg as unknown as { db: unknown }).db).toBeInstanceOf(ShimDb);
    const q = new QuoteStore("/virtual/a/provider.sqlite");
    expect(q.db).toBeInstanceOf(ShimDb);
    const app = buildTenantApi({
      registry: reg,
      auth: { issuer: "https://i/", audience: "a", jwks: (() => {}) as never },
      siwe: { domain: "d", uri: "https://d", chainId: 44005 },
      cfg: { chainId: 44005 } as never,
      client: {} as never,
      indexers: {} as never,
      expectationFor: () => {
        throw new Error("unused");
      },
    });
    expect(app).toBeInstanceOf(FastifyShim);
  });
});

describe("Durable Object storage rules (emulated)", () => {
  it("separate paths are separate namespaces with identical table names", () => {
    const a = new ShimDb("/virtual/idx/0xA.sqlite");
    const b = new ShimDb("/virtual/idx/0xB.sqlite");
    for (const d of [a, b]) d.exec("CREATE TABLE IF NOT EXISTS events (k TEXT PRIMARY KEY)");
    a.prepare("INSERT INTO events (k) VALUES (?)").run("only-a");
    expect(a.prepare("SELECT count(*) n FROM events").get()).toEqual({ n: 1 });
    expect(b.prepare("SELECT count(*) n FROM events").get()).toEqual({ n: 0 });
  });
  it("same path = same data (the Provider reads the registry the Tenant API writes)", () => {
    const w = new ShimDb("/virtual/shared/tenants.sqlite");
    w.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER)");
    w.prepare("INSERT INTO t (x) VALUES (?)").run(7);
    const r = new ShimDb("/virtual/shared/tenants.sqlite", { readOnly: true });
    expect(r.prepare("SELECT x FROM t").all()).toEqual([{ x: 7 }]);
    expect(() => r.prepare("INSERT INTO t (x) VALUES (1)").run()).toThrow(/readonly/);
  });
  it("explicit BEGIN is refused; atomic() commits or rolls back as a unit", () => {
    const d = new ShimDb("/virtual/tx.sqlite");
    d.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER PRIMARY KEY)");
    expect(() => d.exec("BEGIN IMMEDIATE")).toThrow(/explicit transactions/);
    expect(() =>
      atomic(d, () => {
        d.prepare("INSERT INTO t (x) VALUES (1)").run();
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(d.prepare("SELECT count(*) n FROM t").get()).toEqual({ n: 0 });
    atomic(d, () => d.prepare("INSERT INTO t (x) VALUES (2)").run());
    expect(d.prepare("SELECT count(*) n FROM t").get()).toEqual({ n: 1 });
  });
  it("unique violations keep node:sqlite's errcode and un-prefixed table.column", () => {
    const d = new ShimDb("/virtual/u.sqlite");
    d.exec("CREATE TABLE IF NOT EXISTS vaults (deploy_tx TEXT UNIQUE)");
    d.prepare("INSERT INTO vaults (deploy_tx) VALUES (?)").run("0x1");
    try {
      d.prepare("INSERT INTO vaults (deploy_tx) VALUES (?)").run("0x1");
      expect.unreachable();
    } catch (e) {
      expect((e as { errcode?: number }).errcode).toBe(2067);
      expect((e as Error).message).toMatch(/constraint failed: vaults\.deploy_tx$/);
    }
  });
  it("bigint binds: safe values converted, unsafe refused", () => {
    const d = new ShimDb("/virtual/b.sqlite");
    d.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER)");
    d.prepare("INSERT INTO t (x) VALUES (?)").run(4_736_163n);
    expect(d.prepare("SELECT x FROM t").get()).toEqual({ x: 4736163 });
    expect(() => d.prepare("INSERT INTO t (x) VALUES (?)").run(2n ** 60n)).toThrow(/safe integer/);
  });
});

describe("Durable Object equivalents of the host-only tests", () => {
  it("P2 retention at the Owner defaults (8 days at 60 quotes/min, 7-day retention), bulk inserts via atomic()", () => {
    const s = new QuoteStore("/virtual/retention/provider.sqlite");
    const ins = s.db.prepare(
      `INSERT INTO quotes (request_id, resource, service_id, amount_raw, service_version, payee, issued_at, status)
       VALUES (?, '/r', '0x01', '1', 1, '0x02', ?, 'issued')`,
    );
    const t0 = Date.UTC(2026, 11, 1);
    const retentionMs = 7 * 86_400_000;
    const base = { resource: "/r", serviceId: "0x01", amountRaw: "1", serviceVersion: 1, payee: "0x02" };
    s.insert({ ...base, requestId: "0xpaid", issuedAt: new Date(t0).toISOString() });
    s.markPaymentSeen("0xpaid", new Date(t0).toISOString());
    s.insert({ ...base, requestId: "0xdelivered", issuedAt: new Date(t0).toISOString() });
    s.markDelivered("0xdelivered", `0x${"d".repeat(64)}`, new Date(t0).toISOString(), "{}");
    let n = 0;
    let maxDeleted = 0;
    for (let m = 0; m < 8 * 1440; m++) {
      const now = t0 + m * 60_000;
      atomic(s.db, () => {
        for (let i = 0; i < 60; i++) ins.run(`q${n++}`, new Date(now + i * 1000).toISOString());
      });
      maxDeleted = Math.max(
        maxDeleted,
        s.purgeStaleIssued(new Date(now + 60_000 - retentionMs).toISOString(), 500),
      );
    }
    const rows = s.count();
    expect(maxDeleted).toBeLessThanOrEqual(60);
    expect(rows).toBeLessThanOrEqual(7 * 1440 * 60 + 60 + 2);
    expect(rows).toBeGreaterThanOrEqual(7 * 1440 * 60 - 60);
    expect(s.get("0xpaid")?.status).toBe("issued");
    expect(s.get("0xdelivered")?.status).toBe("delivered");
  }, 300_000);
});
