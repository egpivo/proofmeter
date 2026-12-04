/**
 * Register an existing vault / session: registration only. One authenticated POST per attempt (never
 * retried), no wallet, no policy check; unclear outcomes are read back from /api/me; imports are mutually
 * exclusive with the transaction workflow. (Server-side verification is covered in packages/tenant.)
 */
import { renderToStaticMarkup } from "react-dom/server";
import { type Address, getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressStore } from "../src/tenant/flow.js";
import {
  ImportInputError,
  ImportRefusedError,
  ImportSessionForm,
  ImportUncertainError,
  ImportVaultForm,
  importBlockedReason,
  importErrorText,
  importExistingSession,
  importExistingVault,
} from "../src/tenant/importExisting.js";
import { type Me, type TenantApi, TenantApiError } from "../src/tenant/tenantApi.js";

const TX = "0x558504f33142128b910c2dd8aa6d7760fce4fae59a8ff4888f6e09289de38783";
const OWNER = "0x3dCe28873Fe151475D01522BA242C0859800d8aE" as Address;
const VAULT = "0x1B4ecd08476f2CD15Fea2686255556C35e47D249" as Address;
const SESSION = "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F";

const ME_EMPTY: Me = {
  role: "owner",
  tenant: { tenantId: "t", ownerAddress: OWNER },
  vault: null,
  sessions: [],
  onboardingStep: "deploy_vault",
  chainId: 44005,
};
const ME_VAULT: Me = {
  ...ME_EMPTY,
  vault: { address: VAULT, deployTx: TX },
  onboardingStep: "create_session",
};
const ME_SESSION: Me = {
  ...ME_VAULT,
  sessions: [{ address: SESSION, runtime: "codex", revokedAt: null }],
  onboardingStep: "ready",
};

const fakeApi = (
  post: () => Promise<unknown> = async () => ({}),
  get: () => Promise<unknown> = async () => ME_EMPTY,
) => {
  const a = { post: vi.fn(post), get: vi.fn(get) };
  return a as unknown as TenantApi & { post: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
};
const refuse = (status: number, code: string) => async () => {
  throw new TenantApiError(status, code);
};
const network = async () => {
  throw new TypeError("fetch failed");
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
    const api = fakeApi();
    expect(await importExistingVault(api, `  ${TX.toUpperCase().replace("0X", "0x")}  `)).toBe("registered");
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
  ])("definitive refusal %i %s: shown with its code, no read-back, no retry", async (status, code) => {
    const api = fakeApi(refuse(status, code));
    const e = await importExistingVault(api, TX).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ImportRefusedError);
    expect(importErrorText(e)).toContain(code);
    expect(importErrorText(e)).toContain("This import sent no wallet transaction.");
    expect(importErrorText(e)).not.toContain("Nothing was changed");
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
    expect(wallet.request).not.toHaveBeenCalled();
  });
});

describe("unclear outcomes are reconciled from /api/me, never retried", () => {
  it.each([
    ["network", network],
    ["HTTP 502", refuse(502, "bad_gateway")],
    ["HTTP 503", refuse(503, "chain_unavailable")],
    ["HTTP 429", refuse(429, "rate_limited")],
  ])("%s, and the account now shows the vault: registered", async (_n, post) => {
    const api = fakeApi(post, async () => ME_VAULT);
    expect(await importExistingVault(api, TX)).toBe("registered");
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith("/api/me");
  });
  it("network, and the account does not show it: uncertain, says it was checked, no second POST", async () => {
    const api = fakeApi(network, async () => ME_EMPTY);
    const e = await importExistingVault(api, TX).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ImportUncertainError);
    expect(importErrorText(e)).toMatch(/unclear; your account was checked and does not show it registered/);
    expect(importErrorText(e)).toContain("This import sent no wallet transaction.");
    expect(importErrorText(e)).not.toContain("Nothing was changed");
    expect(api.post).toHaveBeenCalledTimes(1);
  });
  it("network and the read-back fails too: tells the Owner to reload before trying again", async () => {
    const api = fakeApi(network, network);
    const e = await importExistingVault(api, TX).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ImportUncertainError);
    expect(importErrorText(e)).toMatch(/could not be checked.*Reload the page/);
    expect(api.post).toHaveBeenCalledTimes(1);
  });
  it("'already registered' is success only if THIS deployment is the account's vault", async () => {
    const mine = fakeApi(refuse(409, "deploy_tx_already_registered"), async () => ME_VAULT);
    expect(await importExistingVault(mine, TX)).toBe("registered");
    const other = fakeApi(refuse(409, "vault_already_registered"), async () => ({
      ...ME_VAULT,
      vault: { address: VAULT, deployTx: `0x${"1".repeat(64)}` },
    }));
    const e = await importExistingVault(other, TX).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ImportRefusedError);
    expect(other.post).toHaveBeenCalledTimes(1);
  });
  it("session: unclear outcome reconciled against active sessions; a revoked entry does not count", async () => {
    const ok = fakeApi(network, async () => ME_SESSION);
    expect(await importExistingSession(ok, SESSION, { owner: OWNER, vault: VAULT })).toBe("registered");
    const revoked = fakeApi(network, async () => ({
      ...ME_VAULT,
      sessions: [{ address: SESSION, runtime: "codex", revokedAt: 1 }],
    }));
    await expect(
      importExistingSession(revoked, SESSION, { owner: OWNER, vault: VAULT }),
    ).rejects.toBeInstanceOf(ImportUncertainError);
    expect(revoked.post).toHaveBeenCalledTimes(1);
  });
  it("an unexpected error never claims nothing changed", () => {
    const t = importErrorText(new Error("boom"));
    expect(t).not.toContain("Nothing was changed");
    expect(t).toMatch(/Reload the page/);
  });
});

describe("register an existing Codex session", () => {
  it("one authenticated POST /api/onboarding/session; no policy targets, no wallet request", async () => {
    const api = fakeApi();
    expect(await importExistingSession(api, SESSION.toLowerCase(), { owner: OWNER, vault: VAULT })).toBe(
      "registered",
    );
    expect(api.post).toHaveBeenCalledTimes(1);
    // only the address: no deposit, ownerCap, velocity or expiry is sent or compared (velocity 15000/3600 stays)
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
    [404, "vault_not_registered"],
  ])("definitive refusal %i %s is surfaced with its code", async (status, code) => {
    const api = fakeApi(refuse(status, code));
    const e = await importExistingSession(api, SESSION, { owner: OWNER, vault: VAULT }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ImportRefusedError);
    expect(importErrorText(e)).toContain(code);
    expect(api.get).not.toHaveBeenCalled();
    expect(wallet.request).not.toHaveBeenCalled();
  });
});

describe("mutual exclusion with the transaction workflow", () => {
  const free = { busy: false, storageProblem: false, records: [] };
  it("free when nothing is running or unresolved", () => {
    expect(importBlockedReason(free)).toBeUndefined();
    expect(
      importBlockedReason({ ...free, records: [{ id: "deposit", status: "confirmed" }] }),
    ).toBeUndefined();
  });
  it("blocked while a transaction action is busy", () => {
    expect(importBlockedReason({ ...free, busy: true })).toMatch(/current step/);
  });
  it("blocked while progress storage has a problem", () => {
    expect(importBlockedReason({ ...free, storageProblem: true })).toMatch(/needs attention/);
  });
  it.each(["submitting", "submitted"])("blocked by a durable %s record, naming the step", (status) => {
    expect(importBlockedReason({ ...free, records: [{ id: "velocity", status }] })).toMatch(
      /still unresolved \(velocity\)/,
    );
  });
  it("deploy step: an own confirmed deployment is left to its watcher", () => {
    expect(
      importBlockedReason({
        ...free,
        records: [{ id: "deploy", status: "confirmed" }],
        confirmedBlocks: true,
      }),
    ).toMatch(/registered automatically/);
  });
  it("records persist across a reload: a fresh store over the same storage still blocks", () => {
    const mem = new Map<string, string>();
    const kv = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    };
    const scope = { chainId: 44005, owner: OWNER, vault: VAULT };
    new ProgressStore(kv as never, scope).set("velocity", "submitted", `0x${"a".repeat(64)}`);
    const reloaded = new ProgressStore(kv as never, scope);
    const records = Object.entries(reloaded.all()).map(([id, r]) => ({ id, status: r.status }));
    expect(importBlockedReason({ ...free, records })).toMatch(/unresolved \(velocity\)/);
  });
  it("a blocked form shows the reason and its button is disabled; no request is possible", () => {
    const api = fakeApi();
    const html = renderToStaticMarkup(
      <ImportVaultForm
        api={api}
        onDone={() => {}}
        blockedReason="A transaction from this browser is still unresolved (deploy)."
      />,
    );
    expect(html).toContain("still unresolved (deploy)");
    expect(html).toMatch(/<button type="button" disabled="">Register existing vault<\/button>/);
    expect(api.post).not.toHaveBeenCalled();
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
  });
});
