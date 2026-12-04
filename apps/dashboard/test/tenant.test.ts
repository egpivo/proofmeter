import { policyVaultAbi } from "@proofmeter/shared";
import { decodeFunctionData, erc20Abi, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployVaultTx, fmt6, policyTxs, revokeSessionTx } from "../src/tenant/onboarding.js";
import { tenantConfigFromEnv } from "../src/tenant/TenantApp.js";
import { TenantApiError, tenantApi } from "../src/tenant/tenantApi.js";

const token = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const session = "0x3333333333333333333333333333333333333333";
const owner = "0x6666666666666666666666666666666666666666";
const plan = {
  token,
  vault,
  owner,
  session,
  serviceId: `0x${"ab".repeat(32)}` as Hex,
  depositRaw: 100_000n,
  ownerCapRaw: 100_000n,
  velocityCapRaw: 30_000n,
  halfLifeSec: 120n,
  perTxRaw: 10_000n,
  sessionCapRaw: 50_000n,
  expiry: 2_000_000_000,
} as const;

describe("onboarding transactions", () => {
  it("formats raw tUSD8", () => {
    expect(fmt6(1n)).toBe("0.000001 tUSD8");
    expect(fmt6(12_345_678n)).toBe("12.345678 tUSD8");
  });
  it("deploy is a contract creation with no destination", () => {
    const tx = deployVaultTx("0x6080", token, vault);
    expect(tx.to).toBeUndefined();
    expect(tx.data.startsWith("0x6080")).toBe(true);
  });
  it("policy plan is the five ordered calls to the Owner's own token and vault", () => {
    const txs = policyTxs(plan);
    expect(txs.map((t) => t.id)).toEqual([
      "approve",
      "deposit",
      "ownerCap",
      "velocity",
      `createSession:${session}`,
    ]);
    expect(txs[0]?.to).toBe(token);
    expect(decodeFunctionData({ abi: erc20Abi, data: txs[0]?.data as Hex }).args).toEqual([vault, 100_000n]);
    for (const t of txs.slice(1)) expect(t.to).toBe(vault);
    const cs = decodeFunctionData({ abi: policyVaultAbi, data: txs[4]?.data as Hex });
    expect(cs.functionName).toBe("createSession");
    expect(cs.args?.[0]).toBe(session);
    for (const t of txs) expect(t.details.length).toBeGreaterThan(0);
  });
  it("rejects inconsistent limits and a session equal to the vault", () => {
    expect(() => policyTxs({ ...plan, session: vault })).toThrow();
    expect(() => policyTxs({ ...plan, session: owner })).toThrow(/Owner wallet/);
    expect(() => policyTxs({ ...plan, session: "0x0000000000000000000000000000000000000000" })).toThrow(
      /zero/,
    );
    expect(() => policyTxs({ ...plan, sessionCapRaw: 5_000n })).toThrow();
    expect(() => policyTxs({ ...plan, ownerCapRaw: 1_000n })).toThrow();
    expect(() => policyTxs({ ...plan, perTxRaw: 0n })).toThrow();
  });
  it("revoke targets the vault", () => {
    const tx = revokeSessionTx(vault, session);
    expect(tx.to).toBe(vault);
    expect(decodeFunctionData({ abi: policyVaultAbi, data: tx.data }).functionName).toBe("revokeSession");
  });
});

describe("tenant API client", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends the bearer token and surfaces server error codes", async () => {
    const fetchMock = vi.fn(async (_u: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
      return new Response(JSON.stringify({ error: "vault_not_registered" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = tenantApi("https://api.example", async () => "tok");
    const err = (await api.get("/api/me").catch((e: unknown) => e)) as TenantApiError;
    expect(err).toBeInstanceOf(TenantApiError);
    expect(err.code).toBe("vault_not_registered");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.example/api/me");
  });
  it("posts JSON bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => new Response(init.body as string)),
    );
    const r = await tenantApi("", async () => "t").post<{ a: number }>("/x", { a: 1 });
    expect(r).toEqual({ a: 1 });
  });
});

describe("tenant config", () => {
  it("is enabled only when all three Auth0 values are present", () => {
    expect(tenantConfigFromEnv({})).toBeUndefined();
    expect(tenantConfigFromEnv({ VITE_AUTH0_DOMAIN: "d", VITE_AUTH0_CLIENT_ID: "c" })).toBeUndefined();
    expect(
      tenantConfigFromEnv({ VITE_AUTH0_DOMAIN: "d", VITE_AUTH0_CLIENT_ID: "c", VITE_AUTH0_AUDIENCE: "a" }),
    ).toEqual({
      domain: "d",
      clientId: "c",
      audience: "a",
      apiBase: "",
      chainId: 44005,
    });
    const full = { VITE_AUTH0_DOMAIN: "d", VITE_AUTH0_CLIENT_ID: "c", VITE_AUTH0_AUDIENCE: "a" };
    // D2: the vault identity is pinned to Aevum; another chain is refused, not silently accepted
    expect(tenantConfigFromEnv({ ...full, VITE_CHAIN_ID: "31337" })).toBeUndefined();
    expect(tenantConfigFromEnv({ ...full, VITE_CHAIN_ID: "abc" })).toBeUndefined();
  });
});
