/**
 * PR #48 acceptance: the Revoke lifecycle. One wallet request per session at a time (synchronous guard),
 * operation state owned by the vault Dashboard so it survives section switches, and an unknown receipt is
 * never reported as a failure nor re-sendable. Wallet and RPC are mocks; nothing is signed or sent.
 */
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overview, receipts, sessions, summaries, timeline, visuals } from "../preview/fixtures.js";
import { VaultDashboard } from "../src/App.js";
import type { RevokeReceipt } from "../src/revoke.js";
import type { RevokeDeps } from "../src/revokeOps.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TX1 = `0x${"ab".repeat(32)}` as Hex;
const TX2 = `0x${"cd".repeat(32)}` as Hex;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function mount(deps: Partial<RevokeDeps>, onRevoked?: (s: string) => Promise<void>, viewer = false) {
  const routes: Record<string, unknown> = {
    "/ops/overview": overview,
    "/ops/sessions": { sessions },
    "/ops/receipts": { receipts },
    "/ops/summaries": summaries,
    "/ops/visuals": visuals,
    "/ops/timeline": timeline,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://localhost").pathname;
    return path in routes ? Response.json(routes[path]) : new Response("nf", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  window.location.hash = "#agents";
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <VaultDashboard
        access={viewer ? "viewer" : "owner"}
        readOnly={viewer}
        revokeDeps={{ confirm: () => true, ...deps }}
        onRevoked={onRevoked as never}
      />,
    );
  });
  await flush();
  const sessionsReads = () =>
    fetchMock.mock.calls.filter(([u]) => String(u).includes("/ops/sessions")).length;
  return { host, sessionsReads };
}

const revokeButtons = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>("[data-testid=session] button")].filter((b) =>
    /Revok/.test(b.textContent ?? ""),
  );
const go = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
const q = (host: HTMLElement, id: string) => host.querySelector(`[data-testid=${id}]`);

describe("revoke lifecycle", () => {
  it("1-2: a double click and clicks while pending start exactly one wallet request", async () => {
    const sent = deferred<{ txHash: Hex }>();
    const send = vi.fn(() => sent.promise);
    const wait = vi.fn(() => new Promise<RevokeReceipt>(() => {}));
    const { host } = await mount({ send, wait });
    const [btn] = revokeButtons(host);
    // two clicks in the same tick, before React re-renders the disabled button
    act(() => {
      btn?.click();
      btn?.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(revokeButtons(host)[0]?.disabled).toBe(true);
    sent.resolve({ txHash: TX1 });
    await flush();
    expect(q(host, "revoke-pending")).not.toBeNull();
    act(() => revokeButtons(host)[0]?.click());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("3-4: switching sections while pending keeps the operation; Agents shows it again", async () => {
    const wait = vi.fn(() => new Promise<RevokeReceipt>(() => {}));
    const { host } = await mount({ send: vi.fn(async () => ({ txHash: TX1 })), wait });
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(q(host, "revoke-pending")).not.toBeNull();
    for (const h of ["#overview", "#governance", "#activity", "#settings"]) {
      await go(h);
      expect(q(host, "revoke-pending")).toBeNull();
    }
    await go("#agents");
    expect(q(host, "revoke-pending")?.textContent).toContain(TX1);
    expect(revokeButtons(host)[0]?.disabled).toBe(true);
  });

  it("5 + 10: a confirmed revoke keeps its success notice and hash, records it and refreshes sessions", async () => {
    const mined = deferred<RevokeReceipt>();
    const onRevoked = vi.fn(async () => {});
    const { host, sessionsReads } = await mount(
      { send: vi.fn(async () => ({ txHash: TX1 })), wait: () => mined.promise },
      onRevoked,
    );
    const before = sessionsReads();
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    await go("#overview");
    mined.resolve({ status: "success", txHash: TX1 });
    await flush();
    await go("#agents");
    const ok = q(host, "revoke-confirmed");
    expect(ok?.textContent).toContain("revoked on chain");
    expect(q(host, "revoke-tx")?.getAttribute("href")).toBe(`${overview.network.explorerUrl}/tx/${TX1}`);
    expect(onRevoked).toHaveBeenCalledWith(sessions[0]?.address);
    expect(sessionsReads()).toBeGreaterThan(before);
  });

  it("6: a wallet rejection says it was cancelled and releases the guard", async () => {
    const send = vi
      .fn<RevokeDeps["send"]>()
      .mockRejectedValueOnce(Object.assign(new Error("User rejected the request."), { code: 4001 }))
      .mockResolvedValueOnce({ txHash: TX1 });
    const { host } = await mount({ send, wait: () => new Promise(() => {}) });
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(q(host, "revoke-cancelled")?.textContent).toContain("cancelled");
    expect(revokeButtons(host)[0]?.disabled).toBe(false);
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("7: a reverted transaction is reported as failed on chain and re-reads the session", async () => {
    const { host, sessionsReads } = await mount({
      send: vi.fn(async () => ({ txHash: TX1 })),
      wait: async () => ({ status: "reverted" as const, txHash: TX1 }),
    });
    const before = sessionsReads();
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    const bad = q(host, "revoke-reverted");
    expect(bad?.textContent).toContain("reverted");
    expect(bad?.textContent).toContain(TX1);
    expect(sessionsReads()).toBeGreaterThan(before);
    expect(revokeButtons(host)[0]?.disabled).toBe(false);
  });

  it("8: a receipt timeout keeps the hash, is not a failure and cannot be re-sent", async () => {
    const send = vi.fn(async () => ({ txHash: TX1 }));
    const wait = vi
      .fn<RevokeDeps["wait"]>()
      .mockRejectedValueOnce(new Error("Timed out while waiting for transaction"))
      .mockResolvedValueOnce({ status: "success", txHash: TX1 });
    const { host } = await mount({ send, wait });
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    const unk = q(host, "revoke-unknown");
    expect(unk?.textContent).toContain(TX1);
    expect(unk?.textContent).toContain("not a failure");
    expect(q(host, "revoke-failed")).toBeNull();
    expect(q(host, "revoke-reverted")).toBeNull();
    act(() => revokeButtons(host)[0]?.click());
    expect(send).toHaveBeenCalledTimes(1);
    // "Check again" re-reads the same hash; it never sends
    const again = [...(unk?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Check again");
    act(() => again?.click());
    await flush();
    expect(wait).toHaveBeenLastCalledWith(TX1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(q(host, "revoke-confirmed")).not.toBeNull();
  });

  it("9: two sessions are revoked independently", async () => {
    const a = deferred<{ txHash: Hex }>();
    const b = deferred<{ txHash: Hex }>();
    const send = vi.fn<RevokeDeps["send"]>().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const wait = vi.fn(async (h: Hex) =>
      h === TX2 ? { status: "reverted" as const, txHash: TX2 } : new Promise<RevokeReceipt>(() => {}),
    );
    const { host } = await mount({ send, wait });
    const [first, second] = revokeButtons(host);
    act(() => first?.click());
    expect(revokeButtons(host)[1]?.disabled).toBe(false);
    act(() => second?.click());
    expect(send).toHaveBeenCalledTimes(2);
    a.resolve({ txHash: TX1 });
    b.resolve({ txHash: TX2 });
    await flush();
    expect(q(host, "revoke-pending")?.textContent).toContain(TX1);
    expect(q(host, "revoke-reverted")?.textContent).toContain(TX2);
    const [x, y] = revokeButtons(host);
    expect(x?.disabled).toBe(true);
    expect(y?.disabled).toBe(false);
  });

  it("a transaction cancelled or replaced in the wallet is never shown as revoked", async () => {
    const { host, sessionsReads } = await mount({
      send: vi.fn(async () => ({ txHash: TX1 })),
      wait: async () => ({ status: "replaced" as const, txHash: TX2 }),
    });
    const before = sessionsReads();
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(q(host, "revoke-confirmed")).toBeNull();
    const n = q(host, "revoke-replaced");
    expect(n?.textContent).toContain("not revoked");
    expect(n?.textContent).toContain(TX2);
    expect(sessionsReads()).toBeGreaterThan(before);
    expect(revokeButtons(host)[0]?.disabled).toBe(false);
  });

  it("a sped-up revoke is confirmed with the replacement hash", async () => {
    const { host } = await mount({
      send: vi.fn(async () => ({ txHash: TX1 })),
      wait: async () => ({ status: "success" as const, txHash: TX2 }),
    });
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(q(host, "revoke-confirmed")).not.toBeNull();
    expect(q(host, "revoke-tx")?.textContent).toBe(TX2);
  });

  it("a failed account record keeps the on-chain revoke reported as confirmed", async () => {
    const send = vi.fn(async () => ({ txHash: TX1 }));
    const onRevoked = vi.fn(async () => {
      throw new Error("the server still did not see the revocation on chain after 24 attempts");
    });
    const { host } = await mount(
      { send, wait: async () => ({ status: "success" as const, txHash: TX1 }) },
      onRevoked,
    );
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    const ok = q(host, "revoke-confirmed");
    expect(ok?.textContent).toContain("revoked on chain");
    expect(ok?.textContent).toContain("recording it in your account failed");
    expect(ok?.textContent).toContain("after 24 attempts");
    expect(ok?.textContent).not.toContain("Reload");
    expect(q(host, "revoke-failed")).toBeNull();
    expect(q(host, "revoke-reverted")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a pre-send wallet error says nothing was sent and releases the guard", async () => {
    const { host } = await mount({
      send: vi.fn(async () => {
        throw new Error("Wallet is on chain 1; switch to chain 44005.");
      }),
    });
    act(() => revokeButtons(host)[0]?.click());
    await flush();
    expect(q(host, "revoke-failed")?.textContent).toContain("Revoke not sent");
    expect(revokeButtons(host)[0]?.disabled).toBe(false);
  });

  it("viewers get no revoke control", async () => {
    const send = vi.fn();
    const { host } = await mount({ send }, undefined, true);
    expect(host.querySelectorAll("[data-testid=session]").length).toBeGreaterThan(0);
    expect(revokeButtons(host)).toHaveLength(0);
  });
});
