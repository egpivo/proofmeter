/**
 * Register an existing vault / session: registration only. One authenticated API call each, no wallet, no
 * policy check, server refusals surfaced unchanged. (Server-side verification is covered in packages/tenant.)
 */
import { renderToStaticMarkup } from "react-dom/server";
import { type Address, getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ImportInputError,
  ImportSessionForm,
  ImportVaultForm,
  importErrorText,
  importExistingSession,
  importExistingVault,
} from "../src/tenant/importExisting.js";
import { type TenantApi, TenantApiError } from "../src/tenant/tenantApi.js";

const TX = "0x558504f33142128b910c2dd8aa6d7760fce4fae59a8ff4888f6e09289de38783";
const OWNER = "0x3dCe28873Fe151475D01522BA242C0859800d8aE" as Address;
const VAULT = "0x1B4ecd08476f2CD15Fea2686255556C35e47D249" as Address;
const SESSION = "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F";

const fakeApi = (
  post: (path: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({}),
) => {
  const a = { post: vi.fn(post), get: vi.fn(async () => ({})) };
  return a as unknown as TenantApi & { post: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
};
const refuse = (status: number, code: string) => async () => {
  throw new TenantApiError(status, code);
};

// any wallet use would go through an injected EIP-1193 provider: make one that records every request
let wallet: { request: ReturnType<typeof vi.fn> };
beforeEach(() => {
  wallet = { request: vi.fn() };
  (globalThis as { ethereum?: unknown }).ethereum = wallet;
});
afterEach(() => {
  delete (globalThis as { ethereum?: unknown }).ethereum;
});

describe("register an existing PolicyVault", () => {
  it("one authenticated POST /api/onboarding/vault with the deployment tx; no wallet request", async () => {
    const api = fakeApi(async () => ({ vault: VAULT, deployBlock: "4736163" }));
    expect(await importExistingVault(api, `  ${TX.toUpperCase().replace("0X", "0x")}  `)).toEqual({
      vault: VAULT,
      deployBlock: "4736163",
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith("/api/onboarding/vault", { deployTx: TX });
    expect(api.get).not.toHaveBeenCalled();
    expect(wallet.request).not.toHaveBeenCalled();
  });
  it.each(["", "0x1234", `${TX}00`, TX.slice(2), `0x${"g".repeat(64)}`])(
    "malformed hash %j is refused before any request",
    async (raw) => {
      const api = fakeApi();
      await expect(importExistingVault(api, raw)).rejects.toBeInstanceOf(ImportInputError);
      expect(api.post).not.toHaveBeenCalled();
    },
  );
  it.each([
    [404, "deploy_tx_not_found"],
    [400, "deployer_not_owner"],
    [400, "vault_runtime_mismatch"],
    [409, "deploy_not_confirmed"],
    [400, "not_a_contract_creation"],
  ])("server refusal %i %s is surfaced unchanged and nothing is retried", async (status, code) => {
    const api = fakeApi(refuse(status, code));
    const e = await importExistingVault(api, TX).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TenantApiError);
    expect(importErrorText(e)).toContain(code);
    expect(importErrorText(e)).toContain("Nothing was changed");
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(wallet.request).not.toHaveBeenCalled();
  });
});

describe("register an existing Codex session", () => {
  it("one authenticated POST /api/onboarding/session; no policy targets, chain reads or wallet request", async () => {
    const api = fakeApi(async () => ({ session: SESSION, vault: VAULT }));
    await importExistingSession(api, SESSION.toLowerCase(), { owner: OWNER, vault: VAULT });
    expect(api.post).toHaveBeenCalledTimes(1);
    // only the address: no deposit, ownerCap, velocity or expiry is sent or compared (e.g. velocity 15000/3600 stays)
    expect(api.post).toHaveBeenCalledWith("/api/onboarding/session", { sessionAddress: getAddress(SESSION) });
    expect(api.get).not.toHaveBeenCalled();
    expect(wallet.request).not.toHaveBeenCalled();
  });
  it.each([
    ["not an address", "0x1234"],
    ["the Owner", OWNER],
    ["the vault", VAULT],
    ["the zero address", "0x0000000000000000000000000000000000000000"],
  ])("%s is refused before any request", async (_n, raw) => {
    const api = fakeApi();
    await expect(importExistingSession(api, raw, { owner: OWNER, vault: VAULT })).rejects.toBeInstanceOf(
      ImportInputError,
    );
    expect(api.post).not.toHaveBeenCalled();
  });
  it.each([
    [400, "session_revoked"],
    [400, "session_not_created"],
    [400, "session_expired"],
    [400, "service_not_allowed"],
    [409, "active_session_exists"],
    [404, "vault_not_registered"],
  ])("server refusal %i %s is surfaced unchanged", async (status, code) => {
    const e = await importExistingSession(fakeApi(refuse(status, code)), SESSION, {
      owner: OWNER,
      vault: VAULT,
    }).catch((x: unknown) => x);
    expect(importErrorText(e)).toContain(code);
    expect(wallet.request).not.toHaveBeenCalled();
  });
  it("a network failure says nothing was sent from the wallet", () => {
    expect(importErrorText(new TypeError("fetch failed"))).toMatch(/Nothing was sent from your wallet/);
  });
});

describe("import forms are an alternative, not a replacement", () => {
  it("render collapsed, with their own submit button and no transaction wording", () => {
    const api = fakeApi();
    const v = renderToStaticMarkup(<ImportVaultForm api={api} onDone={() => {}} />);
    const s = renderToStaticMarkup(
      <ImportSessionForm api={api} owner={OWNER} vault={VAULT} onDone={() => {}} />,
    );
    for (const html of [v, s]) {
      expect(html).toMatch(/^<details/);
      expect(html).toContain("No wallet signature and no transaction");
      expect(html).not.toMatch(/Confirm in your wallet|Review the transactions|Review the deployment/);
    }
    expect(v).toContain("Register existing vault");
    expect(s).toContain("Register existing session");
    expect(s).toContain("current policies are kept");
    expect(api.post).not.toHaveBeenCalled();
  });
});
