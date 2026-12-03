// T1 — Owner-challenge abuse controls: per-principal and per-IP rate limits, bounded outstanding
// challenges, bounded cleanup, and unchanged one-time consumption. No chain involved.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkConfig } from "@proofmeter/shared";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTenantApi, type ChallengeLimits } from "../src/api.js";
import type { VaultIndexers } from "../src/indexers.js";
import { RegistryError, TenantRegistry } from "../src/registry.js";
import type { SiweConfig } from "../src/siwe.js";

const SIWE: SiweConfig = {
  domain: "proofmeter.test",
  uri: "https://proofmeter.test",
  chainId: 44005,
  ttlSec: 300,
};
const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
const P = (u: string) => `${ISS}|auth0|${u}`;
const owner = () => privateKeyToAccount(generatePrivateKey());

let dir: string;
let reg: TenantRegistry;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-challenge-"));
  reg = new TenantRegistry(join(dir, "tenants.sqlite"));
});
afterEach(() => {
  reg.close();
  rmSync(dir, { recursive: true, force: true });
});
const errCode = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof RegistryError ? e.code : String(e);
  }
  return "ok";
};

describe("T1 registry: bounded challenges", () => {
  it("creates challenges normally up to the outstanding cap, then refuses", () => {
    reg.ensureTenant(P("a"));
    const o = owner();
    for (let i = 0; i < 3; i++)
      expect(reg.createOwnerChallenge(P("a"), o.address, SIWE).nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(errCode(() => reg.createOwnerChallenge(P("a"), o.address, SIWE))).toBe("too_many_challenges");
    // another principal is unaffected
    reg.ensureTenant(P("b"));
    expect(errCode(() => reg.createOwnerChallenge(P("b"), owner().address, SIWE))).toBe("ok");
  });

  it("expired challenges stop counting and are purged; other users' valid challenges are kept", () => {
    const t0 = 2_000_000_000;
    reg.ensureTenant(P("a"));
    reg.ensureTenant(P("b"));
    const o = owner();
    for (let i = 0; i < 3; i++) reg.createOwnerChallenge(P("a"), o.address, SIWE, { at: t0 });
    const bValid = reg.createOwnerChallenge(P("b"), owner().address, SIWE, { at: t0 + 200 });
    // a's three expire at t0+300; b's is valid until t0+500
    reg.createOwnerChallenge(P("a"), o.address, SIWE, { at: t0 + 301 });
    const rows = reg.db.prepare("SELECT nonce, principal FROM owner_challenges").all() as {
      nonce: string;
      principal: string;
    }[];
    expect(rows.filter((r) => r.principal === P("a"))).toHaveLength(1);
    expect(rows.map((r) => r.nonce)).toContain(bValid.nonce);
  });

  it("consumed challenges are purged, and a replay of the deleted nonce is still refused", async () => {
    reg.ensureTenant(P("a"));
    const o = owner();
    const c = reg.createOwnerChallenge(P("a"), o.address, SIWE);
    const sig = await o.signMessage({ message: c.message });
    await reg.proveOwner(P("a"), c.nonce, sig, SIWE);
    await expect(reg.proveOwner(P("a"), c.nonce, sig, SIWE)).rejects.toMatchObject({
      code: "challenge_used",
    });
    expect(reg.purgeChallenges()).toBe(1);
    expect(reg.challengeCount()).toBe(0);
    await expect(reg.proveOwner(P("a"), c.nonce, sig, SIWE)).rejects.toMatchObject({
      code: "challenge_not_found",
    });
  });

  it("concurrent consumption of one challenge succeeds exactly once (two connections)", async () => {
    reg.ensureTenant(P("a"));
    const o = owner();
    const c = reg.createOwnerChallenge(P("a"), o.address, SIWE);
    const sig = await o.signMessage({ message: c.message });
    const reg2 = new TenantRegistry(join(dir, "tenants.sqlite"));
    try {
      const r = await Promise.allSettled([
        reg.proveOwner(P("a"), c.nonce, sig, SIWE),
        reg2.proveOwner(P("a"), c.nonce, sig, SIWE),
        reg.proveOwner(P("a"), c.nonce, sig, SIWE),
      ]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      for (const x of r.filter((x) => x.status === "rejected"))
        expect((x as PromiseRejectedResult).reason.code).toBe("challenge_used");
    } finally {
      reg2.close();
    }
  });

  it("purging is bounded per call", () => {
    const t0 = 2_000_000_000;
    for (let u = 0; u < 30; u++) {
      reg.ensureTenant(P(`u${u}`));
      reg.createOwnerChallenge(P(`u${u}`), owner().address, SIWE, { at: t0 });
    }
    expect(reg.purgeChallenges(t0 + 1000, 10)).toBe(10);
    expect(reg.challengeCount()).toBe(20);
  });

  it("table size stays bounded under repeated requests over time", () => {
    reg.ensureTenant(P("a"));
    const o = owner();
    let t = 2_000_000_000;
    let refused = 0;
    for (let i = 0; i < 2000; i++) {
      if (
        errCode(() => reg.createOwnerChallenge(P("a"), o.address, SIWE, { at: t })) === "too_many_challenges"
      )
        refused++;
      t += 30; // 2000 requests spread over ~16 hours
      expect(reg.challengeCount()).toBeLessThanOrEqual(3 + 1);
    }
    expect(refused).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- API-level rate limits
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

describe("T1 API: challenge rate limits", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  afterAll(async () => app?.close());
  const build = (limits: Partial<ChallengeLimits>, trustProxy: string[] | false = false) => {
    app = buildTenantApi({
      registry: reg,
      auth: { issuer: ISS, audience: AUD, jwks },
      siwe: SIWE,
      cfg: { chainId: 44005 } as NetworkConfig,
      client: {} as PublicClient,
      indexers: {} as VaultIndexers,
      expectationFor: () => {
        throw new Error("unused");
      },
      challengeLimits: limits,
      trustProxy,
    });
    return app;
  };
  const challenge = async (
    a: FastifyInstance,
    sub: string,
    ip: string,
    headers: Record<string, string> = {},
  ) =>
    a.inject({
      method: "POST",
      url: "/api/onboarding/owner-challenge",
      remoteAddress: ip,
      headers: { authorization: `Bearer ${await sign(sub)}`, ...headers },
      payload: { ownerAddress: owner().address },
    });

  it("normal creation succeeds", async () => {
    const a = build({});
    const r = await challenge(a, "auth0|a", "198.51.100.1");
    expect(r.statusCode).toBe(200);
    expect(r.json().nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it("limits each principal, before any database work", async () => {
    const a = build({ perPrincipal: 2, perIp: 100, maxOutstanding: 100 });
    expect((await challenge(a, "auth0|a", "198.51.100.1")).statusCode).toBe(200);
    expect((await challenge(a, "auth0|a", "198.51.100.2")).statusCode).toBe(200);
    const before = reg.challengeCount();
    const r = await challenge(a, "auth0|a", "198.51.100.3");
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toBe("rate_limited");
    expect(r.headers["retry-after"]).toBeDefined();
    expect(reg.challengeCount()).toBe(before);
    expect((await challenge(a, "auth0|b", "198.51.100.3")).statusCode).toBe(200);
  });

  it("limits each client address across principals", async () => {
    const a = build({ perPrincipal: 100, perIp: 2, maxOutstanding: 100 });
    expect((await challenge(a, "auth0|a", "198.51.100.1")).statusCode).toBe(200);
    expect((await challenge(a, "auth0|b", "198.51.100.1")).statusCode).toBe(200);
    expect((await challenge(a, "auth0|c", "198.51.100.1")).statusCode).toBe(429);
    expect((await challenge(a, "auth0|c", "198.51.100.2")).statusCode).toBe(200);
  });

  it("ignores a spoofed X-Forwarded-For unless the peer is a trusted proxy", async () => {
    const a = build({ perPrincipal: 100, perIp: 1, maxOutstanding: 100 });
    expect(
      (await challenge(a, "auth0|a", "198.51.100.1", { "x-forwarded-for": "203.0.113.1" })).statusCode,
    ).toBe(200);
    expect(
      (await challenge(a, "auth0|b", "198.51.100.1", { "x-forwarded-for": "203.0.113.2" })).statusCode,
    ).toBe(429);
    await app?.close();
    const t = build({ perPrincipal: 100, perIp: 1, maxOutstanding: 100 }, ["10.0.0.5"]);
    expect((await challenge(t, "auth0|a", "10.0.0.5", { "x-forwarded-for": "203.0.113.1" })).statusCode).toBe(
      200,
    );
    expect((await challenge(t, "auth0|b", "10.0.0.5", { "x-forwarded-for": "203.0.113.2" })).statusCode).toBe(
      200,
    );
  });

  it("the outstanding cap answers 429 too_many_challenges", async () => {
    const a = build({ perPrincipal: 100, perIp: 100, maxOutstanding: 2 });
    await challenge(a, "auth0|a", "198.51.100.1");
    await challenge(a, "auth0|a", "198.51.100.1");
    const r = await challenge(a, "auth0|a", "198.51.100.1");
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toBe("too_many_challenges");
  });

  it("unauthenticated requests are refused before the limiter or the database", async () => {
    const a = build({});
    const r = await a.inject({
      method: "POST",
      url: "/api/onboarding/owner-challenge",
      remoteAddress: "198.51.100.1",
      payload: {},
    });
    expect(r.statusCode).toBe(401);
    expect(reg.challengeCount()).toBe(0);
  });
});
