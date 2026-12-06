// @vitest-environment jsdom
/**
 * Hosted Claude session panel: plan validation mirrors createSession, the Owner-wallet createSession is the only
 * transaction, register/discard go through the authenticated TenantApi (no token handling), and the revoke
 * outcome shows the hosted-key status separately. All wallet and API traffic is mocked.
 */
import { DEMO_SERVICE_ID, policyVaultAbi } from "@proofmeter/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { type Address, decodeFunctionData, encodeFunctionResult, type Hex, numberToHex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/tenant/pinned.js", () => ({ assertPinnedVault: vi.fn(async () => undefined) }));
vi.mock("../src/tenant/wallet.js", async (orig) => ({
  ...(await orig<typeof import("../src/tenant/wallet.js")>()),
  waitForReceipt: vi.fn(async () => ({ status: "success" })),
}));

import {
  ClaudeSessionPanel,
  claudeCreateSessionTx,
  claudeErrorText,
  gasGuidance,
  onChainDiscardWarning,
  type PendingHosted,
  parseServices,
  RevokeOutcomeCard,
  resumePhase,
  validateClaudePlan,
} from "../src/tenant/ClaudeSession.js";
import { assertPinnedVault } from "../src/tenant/pinned.js";
import { type TenantApi, TenantApiError } from "../src/tenant/tenantApi.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const SESSION = "0x3333333333333333333333333333333333333333" as Address;
const NOW = 1_800_000_000;
const base = {
  vault: VAULT,
  owner: OWNER,
  session: SESSION,
  perTxRaw: 10_000n,
  sessionCapRaw: 20_000n,
  expiry: NOW + 86_400,
  services: [DEMO_SERVICE_ID],
  now: NOW,
};

describe("plan validation (mirrors PolicyVault.createSession)", () => {
  it("accepts a valid plan and encodes createSession with the Owner's values", () => {
    expect(validateClaudePlan(base)).toBeUndefined();
    const tx = claudeCreateSessionTx(base);
    expect(tx.to).toBe(VAULT);
    const d = decodeFunctionData({ abi: policyVaultAbi, data: tx.data });
    expect(d.functionName).toBe("createSession");
    expect(d.args).toEqual([SESSION, 10_000n, 20_000n, NOW + 86_400, [DEMO_SERVICE_ID]]);
  });
  it.each([
    [{ perTxRaw: 0n }, "greater than 0"],
    [{ sessionCapRaw: 9_999n }, "at least the per-payment"],
    [{ expiry: NOW }, "future"],
    [{ services: [] }, "at least one service"],
    [{ services: [`0x${"0".repeat(64)}` as Hex] }, "cannot be zero"],
    [{ session: OWNER }, "Owner wallet"],
    [{ session: VAULT }, "differ from the vault"],
    [{ session: "0x0000000000000000000000000000000000000000" as Address }, "zero address"],
  ])("refuses %o", (patch, msg) => {
    expect(validateClaudePlan({ ...base, ...patch })).toContain(msg);
    expect(() => claudeCreateSessionTx({ ...base, ...patch })).toThrow();
  });
  it("parses the allowlist strictly and removes duplicates", () => {
    expect(parseServices(`${DEMO_SERVICE_ID}\n${DEMO_SERVICE_ID.toUpperCase().replace("0X", "0x")}`)).toEqual(
      [DEMO_SERVICE_ID.toLowerCase()],
    );
    expect(parseServices("0x1234")).toContain("Not a bytes32");
  });
  it("gas guidance counts payments at the fee ceiling", () => {
    expect(gasGuidance(0n)).toEqual({ payments: 0n, funded: false });
    expect(gasGuidance(5_000_000_000_000_000n).payments).toBe(2n);
  });
  it("maps every Tenant API code the panel handles", () => {
    for (const c of [
      "hosted_signer_disabled",
      "hosted_key_not_prepared",
      "chain_mismatch",
      "active_session_exists",
      "not_revoked_on_chain",
      "deployment_unverified",
    ])
      expect(claudeErrorText(new TenantApiError(409, c))).not.toBe(c);
  });
});

describe("revoke outcome", () => {
  it("shows on-chain, registry and hosted-key status separately", () => {
    const html = renderToStaticMarkup(
      <RevokeOutcomeCard
        r={{
          session: SESSION,
          revokedOnChain: true,
          revokedAt: NOW,
          runtime: "claude",
          hostedKey: "deleted",
        }}
      />,
    );
    expect(html).toContain("Claude session");
    expect(html).toContain("revoked");
    expect(html).toContain(new Date(NOW * 1000).toISOString());
    expect(html).toMatch(/Hosted session key.*deleted/);
  });
});

// ---------------------------------------------------------------- interactive flow (jsdom)
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};
const click = async (text: string) => {
  const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.includes(text));
  if (!b) throw new Error(`no button "${text}" in: ${host.textContent}`);
  await act(async () => b.click());
  await flush();
};

function fakeWallet(balanceWei = 4_000_000_000_000_000n) {
  const sent: Array<Record<string, string>> = [];
  const eth = {
    sent,
    request: vi.fn(async ({ method, params }: { method: string; params?: unknown[] }) => {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [OWNER];
        case "eth_chainId":
          return numberToHex(44005);
        case "eth_sendTransaction":
          sent.push(params?.[0] as Record<string, string>);
          return `0x${"ab".repeat(32)}`;
        case "eth_getBalance":
          return numberToHex(balanceWei);
        case "eth_call":
          return encodeFunctionResult({
            abi: policyVaultAbi,
            functionName: "getSession",
            result: {
              perTxCap: 10_000n,
              sessionCap: 20_000n,
              spent: 0n,
              expiry: NOW + 86_400,
              revoked: false,
              generation: 1,
            } as never,
          });
        default:
          throw new Error(`unexpected ${method}`);
      }
    }),
  };
  return eth;
}

type Get = (path: string) => Promise<unknown>;
const none: Get = async () => ({ pending: null });
const api = (post: (path: string, body: unknown) => Promise<unknown>, get: Get = none) =>
  ({ get: vi.fn(get), post: vi.fn(post) }) as unknown as TenantApi & {
    post: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
const pending = (onChain: Partial<PendingHosted["onChain"]> = {}): PendingHosted => ({
  sessionAddress: SESSION,
  chainId: 44005,
  onChain: {
    createdOnChain: false,
    revoked: false,
    expiry: 0,
    authorized: false,
    nativeBalanceWei: "0",
    ...onChain,
  },
});
const withPending =
  (p: PendingHosted | null): Get =>
  async () => ({ pending: p });
const render = async (a: TenantApi, extra: { activeClaude?: string; wallet?: () => never } = {}) =>
  act(async () =>
    root.render(
      <ClaudeSessionPanel
        api={a}
        vault={VAULT}
        owner={OWNER}
        chainId={44005}
        activeClaude={extra.activeClaude}
        onRegistered={onRegistered}
        {...(extra.wallet ? { wallet: extra.wallet } : {})}
      />,
    ),
  );
let onRegistered = vi.fn();
beforeEach(() => {
  onRegistered = vi.fn();
});

describe("resume helpers", () => {
  it("resumes at createSession, or at gas/register once the address is authorized on chain", () => {
    expect(resumePhase(null)).toEqual({ kind: "idle" });
    expect(resumePhase(pending())).toEqual({ kind: "prepared", session: SESSION });
    expect(resumePhase(pending({ createdOnChain: true, authorized: true, nativeBalanceWei: "5" }))).toEqual({
      kind: "created",
      session: SESSION,
      balanceWei: 5n,
    });
  });
  it("the on-chain discard warning names an active session and stranded gas", () => {
    const w = onChainDiscardWarning(
      pending({ createdOnChain: true, authorized: true, nativeBalanceWei: "1000000000000000" }).onChain,
    );
    expect(w).toContain("ACTIVE session on chain");
    expect(w).toContain("revokeSession");
    expect(w).toContain("0.001 tQDAY");
  });
});

describe("ClaudeSessionPanel", () => {
  it("shows the disabled notice when the deployment has no hosted signer", async () => {
    const off: Get = async () => {
      throw new TenantApiError(404, "hosted_signer_disabled");
    };
    await render(api(async () => ({}), off));
    expect(host.querySelector("[data-testid=claude-disabled]")).not.toBeNull();
  });

  it("prepare → createSession (Owner wallet, legacy, pinned vault check) → gas check → register", async () => {
    const eth = fakeWallet();
    const a = api(async (path) =>
      path === "/api/hosted-session/prepare"
        ? { sessionAddress: SESSION, runtime: "claude" }
        : { runtime: "claude" },
    );
    await render(a, { wallet: (() => eth) as never });
    expect(a.get).toHaveBeenCalledWith("/api/hosted-session/pending");
    await click("Prepare");
    expect(host.querySelector("[data-testid=claude-address]")?.textContent).toBe(SESSION);
    expect(localStorage.length).toBe(0); // nothing in browser storage: resume comes from the server
    await click("Review createSession");
    expect(host.textContent).toContain("PolicyVault.createSession");
    await click("Open my wallet to confirm");
    expect(assertPinnedVault).toHaveBeenCalledWith(eth, VAULT, OWNER);
    expect(eth.sent).toHaveLength(1);
    expect(eth.sent[0]).toMatchObject({ from: OWNER, to: VAULT, type: "0x0" });
    expect(decodeFunctionData({ abi: policyVaultAbi, data: eth.sent[0]?.data as Hex }).functionName).toBe(
      "createSession",
    );
    expect(host.querySelector("[data-testid=claude-gas]")?.textContent).toContain("about 2 payments");
    await click("Register");
    expect(a.post).toHaveBeenLastCalledWith("/api/hosted-session/register", { sessionAddress: SESSION });
    expect(onRegistered).toHaveBeenCalled();
    expect(host.querySelector("[data-testid=claude-registered]")).not.toBeNull();
  });

  it("a reload or another browser resumes the server's pending key instead of preparing a new one", async () => {
    const a = api(async () => ({}), withPending(pending()));
    await render(a);
    expect(host.querySelector("[data-testid=claude-address]")?.textContent).toBe(SESSION);
    expect(a.post).not.toHaveBeenCalled();
  });

  it("an address already authorized on chain resumes at gas and register", async () => {
    await render(
      api(
        async () => ({}),
        withPending(pending({ createdOnChain: true, authorized: true, nativeBalanceWei: "0" })),
      ),
    );
    expect(host.textContent).toContain("Fund gas");
    expect(host.textContent).toContain("Register");
    expect(host.textContent).not.toContain("Review createSession");
  });

  it("a prepare refused as hosted_key_pending loads the existing key", async () => {
    let p: PendingHosted | null = null;
    const a = api(
      async () => {
        p = pending(); // prepared meanwhile in another browser
        throw new TenantApiError(409, "hosted_key_pending");
      },
      async () => ({ pending: p }),
    );
    await render(a);
    await click("Prepare");
    expect(host.querySelector("[data-testid=claude-address]")?.textContent).toBe(SESSION);
  });

  it("refuses an invalid plan before any wallet call", async () => {
    const eth = fakeWallet();
    await render(
      api(async () => ({}), withPending(pending())),
      { wallet: (() => eth) as never },
    );
    const caps = host.querySelectorAll("input");
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(caps[1], "5000"); // session cap below the per-payment limit
      caps[1]?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Review createSession");
    expect(host.textContent).toContain("Session cap must be at least the per-payment limit");
    expect(eth.request).not.toHaveBeenCalled();
  });

  it("discards an unregistered key only on the Owner's confirmation and returns to prepare", async () => {
    const a = api(async () => ({ hostedKey: "deleted" }), withPending(pending()));
    await render(a);
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click("Discard");
    expect(a.post).not.toHaveBeenCalled();
    await click("Discard");
    expect(a.post).toHaveBeenCalledWith("/api/hosted-session/discard", {});
    expect(host.textContent).toContain("Prepare Claude session key");
  });

  it("a funded or on-chain key needs a second, specific confirmation before acknowledgeOnChain is sent", async () => {
    const onChain = pending({ createdOnChain: true, authorized: true, nativeBalanceWei: "1000" });
    const a = api(async (_path, body) => {
      if ((body as { acknowledgeOnChain?: boolean }).acknowledgeOnChain !== true)
        throw new TenantApiError(409, "hosted_key_on_chain");
      return { hostedKey: "deleted" };
    }, withPending(onChain));
    await render(a);
    const confirm = vi.mocked(window.confirm);
    confirm.mockReturnValueOnce(true).mockReturnValueOnce(false); // declines the on-chain warning
    await click("Discard");
    expect(a.post).toHaveBeenCalledTimes(1);
    expect(a.post).not.toHaveBeenCalledWith("/api/hosted-session/discard", { acknowledgeOnChain: true });
    expect(host.querySelector("[data-testid=claude-address]")?.textContent).toBe(SESSION);
    expect(String(confirm.mock.calls.at(-1)?.[0])).toContain("ACTIVE session on chain");
    await click("Discard"); // both confirmations accepted
    expect(a.post).toHaveBeenLastCalledWith("/api/hosted-session/discard", { acknowledgeOnChain: true });
    expect(host.textContent).toContain("Prepare Claude session key");
  });

  it("shows a register refusal as text and keeps the key pending", async () => {
    const eth = fakeWallet(0n);
    const a = api(async () => {
      throw new TenantApiError(409, "chain_mismatch");
    }, withPending(pending()));
    await render(a, { wallet: (() => eth) as never });
    await click("Continue to gas check");
    expect(host.textContent).toContain("Not funded yet");
    await click("Register");
    expect(host.textContent).toContain("does not match the key's chain");
    expect(host.querySelector("[data-testid=claude-address]")?.textContent).toBe(SESSION);
  });

  it("an active Claude session hides setup and points to revoke", async () => {
    const a = api(async () => ({}));
    await render(a, { activeClaude: SESSION });
    expect(host.querySelector("[data-testid=claude-active]")?.textContent).toContain("Revoke");
    expect(host.textContent).not.toContain("Prepare");
    expect(a.get).not.toHaveBeenCalled();
  });
});
