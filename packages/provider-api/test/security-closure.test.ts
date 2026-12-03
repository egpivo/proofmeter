/**
 * P3: a single-vault Provider never issues a tenant-bound quote (vault/session headers are ignored and not
 * stored) and refuses to settle a tenant-bound quote found in its store, before any payment verification.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMO_SERVICE_ID, type NetworkConfig, PAYMENT_HEADERS } from "@proofmeter/shared";
import type { FastifyInstance } from "fastify";
import type { PublicClient } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProviderApp } from "../src/app.js";
import { QuoteStore } from "../src/store.js";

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
const TENANT_VAULT = "0x6666666666666666666666666666666666666666";
const TENANT_SESSION = "0x7777777777777777777777777777777777777777";

let dir: string;
let app: FastifyInstance | undefined;
let rpcCalls = 0;
const client = {
  readContract: async () => {
    rpcCalls++;
    return [
      "0x1111111111111111111111111111111111111111",
      "0x2222222222222222222222222222222222222222",
      1000n,
      1,
      true,
    ];
  },
  getTransactionReceipt: async () => {
    rpcCalls++;
    throw new Error("must not be reached");
  },
} as unknown as PublicClient;

const build = () => {
  app = buildProviderApp({
    cfg: CFG,
    publicClient: client,
    serviceId: DEMO_SERVICE_ID,
    dbPath: join(dir, "provider.sqlite"),
  });
  return app;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-p3-"));
  rpcCalls = 0;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("P3 single-vault mode refuses tenant-bound quotes", () => {
  it("single-vault quotes are never tenant-bound: vault/session headers are ignored and not stored", async () => {
    const a = build();
    expect((await a.inject({ method: "GET", url: "/v1/market-data/ETH" })).statusCode).toBe(402);
    const r = await a.inject({
      method: "GET",
      url: "/v1/market-data/ETH",
      headers: {
        [PAYMENT_HEADERS.vault]: TENANT_VAULT,
        [PAYMENT_HEADERS.session]: TENANT_SESSION,
      },
    });
    expect(r.statusCode).toBe(402);
    // quoted for the Provider's OWN vault, not the named one; nothing from the headers was stored
    expect(JSON.stringify(r.json()).toLowerCase()).not.toContain(TENANT_VAULT.slice(2));
    const rid = r.json().requirement.requestId as string;
    await a.close();
    app = undefined;
    const s = new QuoteStore(join(dir, "provider.sqlite"));
    expect(s.get(rid)?.vault ?? null).toBeNull();
    expect(s.get(rid)?.session ?? null).toBeNull();
    s.close();
  });

  it("a tenant-bound quote found in the store is never settled (no payment verification)", async () => {
    const requestId = `0x${"ab".repeat(32)}`;
    const s = new QuoteStore(join(dir, "provider.sqlite"));
    s.insert({
      requestId,
      resource: "/v1/market-data/ETH",
      serviceId: DEMO_SERVICE_ID,
      amountRaw: "1000",
      serviceVersion: 1,
      payee: "0x2222222222222222222222222222222222222222",
      issuedAt: new Date().toISOString(),
      vault: TENANT_VAULT,
      session: TENANT_SESSION,
    } as never);
    s.close();
    const r = await build().inject({
      method: "GET",
      url: "/v1/market-data/ETH",
      headers: { [PAYMENT_HEADERS.requestId]: requestId, [PAYMENT_HEADERS.txHash]: `0x${"cd".repeat(32)}` },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("tenant_bound_quote_unsupported");
    expect(rpcCalls).toBe(0);
  });
});
