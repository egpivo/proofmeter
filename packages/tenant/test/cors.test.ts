// Tenant API CORS for the hosted Dashboard, and client-address derivation behind cloudflared. No chain involved.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkConfig } from "@proofmeter/shared";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTenantApi, type ChallengeLimits } from "../src/api.js";
import { parseCorsOrigins } from "../src/cors.js";
import type { VaultIndexers } from "../src/indexers.js";
import { TenantRegistry } from "../src/registry.js";

const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
const DASH = "https://proofmeter.egpivo.dev";
const VIEWER_SUB = "auth0|judge";
const VAULT = "0x1111111111111111111111111111111111111111";

let dir: string;
let reg: TenantRegistry;
let app: FastifyInstance | undefined;
let sign: (sub: string) => Promise<string>;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" }] });
  sign = async (sub) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ scope: "openid" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(kp.privateKey);
  };
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-cors-"));
  reg = new TenantRegistry(join(dir, "tenants.sqlite"));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  reg.close();
  rmSync(dir, { recursive: true, force: true });
});

const build = (
  o: { cors?: string[]; trustProxy?: string[] | false; limits?: Partial<ChallengeLimits> } = {},
) => {
  app = buildTenantApi({
    registry: reg,
    auth: { issuer: ISS, audience: AUD, jwks },
    siwe: { domain: "proofmeter.egpivo.dev", uri: DASH, chainId: 44005, ttlSec: 300 },
    cfg: { chainId: 44005 } as NetworkConfig,
    client: {} as PublicClient,
    indexers: {} as VaultIndexers,
    expectationFor: () => {
      throw new Error("unused");
    },
    viewers: new Map([[`${ISS}|${VIEWER_SUB}`, VAULT]]),
    ...(o.cors ? { corsOrigins: o.cors } : {}),
    ...(o.trustProxy !== undefined ? { trustProxy: o.trustProxy } : {}),
    ...(o.limits ? { challengeLimits: o.limits } : {}),
  });
  return app;
};
const preflight = (
  a: FastifyInstance,
  origin: string,
  method = "POST",
  headers = "authorization,content-type",
) =>
  a.inject({
    method: "OPTIONS",
    url: "/api/onboarding/owner-challenge",
    headers: { origin, "access-control-request-method": method, "access-control-request-headers": headers },
  });

describe("TENANT_CORS_ORIGINS parsing", () => {
  it("unset or empty: CORS off", () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins("  ")).toEqual([]);
  });
  it("exact https origins, normalized and de-duplicated", () => {
    expect(parseCorsOrigins(`${DASH}, ${DASH}/`)).toEqual([DASH]);
  });
  it.each([
    "*",
    "https://*.egpivo.dev",
    "http://proofmeter.egpivo.dev",
    "https://proofmeter.egpivo.dev/app",
    "https://proofmeter.egpivo.dev/?x",
    "https://proofmeter.egpivo.dev/#x",
    "https://user@proofmeter.egpivo.dev",
    "proofmeter.egpivo.dev",
    `${DASH},`,
    "https:proofmeter.egpivo.dev",
    "https:/proofmeter.egpivo.dev",
    "https:\\\\proofmeter.egpivo.dev",
    "https://proofmeter.egpivo.dev\\",
    "HTTPS://proofmeter.egpivo.dev",
  ])("rejects %s", (raw) => {
    expect(() => parseCorsOrigins(raw)).toThrow(/TENANT_CORS_ORIGINS/);
  });
});

describe("CORS: approved Dashboard origin only", () => {
  it("preflight from the Dashboard is answered without a token", async () => {
    const r = await preflight(build({ cors: [DASH] }), DASH);
    expect(r.statusCode).toBe(204);
    expect(r.headers["access-control-allow-origin"]).toBe(DASH);
    expect(r.headers["access-control-allow-methods"]).toBe("GET, HEAD, POST");
    expect(r.headers["access-control-allow-headers"]).toBe("authorization, content-type");
    expect(r.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(String(r.headers.vary)).toMatch(/Origin/);
  });
  it("preflight for an unregistered path is answered the same way (no route enumeration via 404)", async () => {
    const a = build({ cors: [DASH] });
    const r = await a.inject({
      method: "OPTIONS",
      url: "/ops/overview",
      headers: {
        origin: DASH,
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(r.statusCode).toBe(204);
  });
  it("preflight asking for another method or header is refused", async () => {
    const a = build({ cors: [DASH] });
    expect((await preflight(a, DASH, "DELETE")).statusCode).toBe(403);
    expect((await preflight(a, DASH, "POST", "authorization,x-forwarded-for")).statusCode).toBe(403);
  });
  it("preflight from an unapproved origin is refused, with no allow-origin header", async () => {
    const r = await preflight(build({ cors: [DASH] }), "https://evil.example");
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("origin_not_allowed");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("an authorized request from the Dashboard carries Authorization and gets the allow-origin header", async () => {
    const r = await build({ cors: [DASH] }).inject({
      method: "GET",
      url: "/api/me",
      headers: { origin: DASH, authorization: `Bearer ${await sign("auth0|alice")}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe(DASH);
    expect(r.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(String(r.headers.vary)).toMatch(/Origin/);
  });
  it("a request from an unapproved origin is refused even with a valid token", async () => {
    const r = await build({ cors: [DASH] }).inject({
      method: "GET",
      url: "/api/me",
      headers: { origin: "https://evil.example", authorization: `Bearer ${await sign("auth0|alice")}` },
    });
    expect(r.statusCode).toBe(403);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("missing token from the approved origin is still 401", async () => {
    const r = await build({ cors: [DASH] }).inject({
      method: "GET",
      url: "/api/me",
      headers: { origin: DASH },
    });
    expect(r.statusCode).toBe(401);
  });
  it("viewer restrictions are unchanged: a viewer's POST from the Dashboard is 403 viewer_read_only", async () => {
    const r = await build({ cors: [DASH] }).inject({
      method: "POST",
      url: "/api/sessions/revoke",
      headers: { origin: DASH, authorization: `Bearer ${await sign(VIEWER_SUB)}` },
      payload: {},
    });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("viewer_read_only");
  });
  it("CORS off (default): no CORS headers, Origin is not checked, auth unchanged", async () => {
    const a = build();
    const r = await a.inject({
      method: "GET",
      url: "/api/me",
      headers: { origin: "http://localhost:5173", authorization: `Bearer ${await sign("auth0|alice")}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await preflight(a, DASH)).statusCode).toBe(401);
  });
  it("health needs neither token nor Origin", async () => {
    expect((await build({ cors: [DASH] }).inject({ method: "GET", url: "/api/health" })).statusCode).toBe(
      200,
    );
  });
});

describe("client address behind cloudflared (PROOFMETER_TRUSTED_PROXIES=127.0.0.1)", () => {
  // Cloudflare appends the connecting client's address to X-Forwarded-For; anything to its left was supplied
  // by the client. cloudflared connects from 127.0.0.1. Fastify walks right-to-left through trusted hops only.
  const challenge = async (a: FastifyInstance, sub: string, xff: string, peer = "127.0.0.1") =>
    a.inject({
      method: "POST",
      url: "/api/onboarding/owner-challenge",
      remoteAddress: peer,
      headers: { origin: DASH, authorization: `Bearer ${await sign(sub)}`, "x-forwarded-for": xff },
      payload: { ownerAddress: privateKeyToAccount(generatePrivateKey()).address },
    });
  const limits = { perPrincipal: 100, perIp: 1, maxOutstanding: 100 };

  it("keys the limiter on the Cloudflare-appended client address; a spoofed left entry does not help", async () => {
    const a = build({ cors: [DASH], trustProxy: ["127.0.0.1"], limits });
    expect((await challenge(a, "auth0|a", "198.51.100.7")).statusCode).toBe(200);
    expect((await challenge(a, "auth0|b", "203.0.113.1, 198.51.100.7")).statusCode).toBe(429);
    expect((await challenge(a, "auth0|c", "198.51.100.8")).statusCode).toBe(200);
  });
  it("a direct (non-proxy) peer's X-Forwarded-For is ignored", async () => {
    const a = build({ cors: [DASH], trustProxy: ["127.0.0.1"], limits });
    expect((await challenge(a, "auth0|a", "198.51.100.1", "192.0.2.50")).statusCode).toBe(200);
    expect((await challenge(a, "auth0|b", "198.51.100.2", "192.0.2.50")).statusCode).toBe(429);
  });
});
