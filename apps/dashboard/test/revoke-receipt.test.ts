/**
 * waitForRevokeReceipt: viem follows same-nonce replacements, so the receipt it returns may not be the
 * revoke's. A wallet "Cancel" or other replacement must come back as "replaced", never as success.
 */
import type { Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

const TX = `0x${"ab".repeat(32)}` as Hex;
const OTHER = `0x${"cd".repeat(32)}` as Hex;
let behave: (a: { onReplaced?: (x: { reason: string }) => void }) => Promise<unknown>;

vi.mock("viem", async (orig) => ({
  ...(await orig<typeof import("viem")>()),
  createPublicClient: () => ({ waitForTransactionReceipt: (a: never) => behave(a) }),
}));
const { waitForRevokeReceipt } = await import("../src/revoke.js");

afterEach(() => vi.unstubAllGlobals());

describe("waitForRevokeReceipt", () => {
  it.each([
    ["the revoke itself", undefined, TX, { status: "success", txHash: TX }],
    ["a speed-up (repriced)", "repriced", OTHER, { status: "success", txHash: OTHER }],
    ["a wallet Cancel", "cancelled", OTHER, { status: "replaced", txHash: OTHER }],
    ["another same-nonce tx", "replaced", OTHER, { status: "replaced", txHash: OTHER }],
  ])("%s", async (_n, reason, hash, want) => {
    vi.stubGlobal("window", { ethereum: { request: vi.fn() } });
    behave = async (a) => {
      if (reason) a.onReplaced?.({ reason });
      return { status: "success", transactionHash: hash };
    };
    expect(await waitForRevokeReceipt(TX)).toEqual(want);
  });

  it("a timeout throws (outcome unknown), it is not a result", async () => {
    vi.stubGlobal("window", { ethereum: { request: vi.fn() } });
    behave = async () => {
      throw new Error("Timed out while waiting for transaction");
    };
    await expect(waitForRevokeReceipt(TX)).rejects.toThrow(/Timed out/);
  });
});
