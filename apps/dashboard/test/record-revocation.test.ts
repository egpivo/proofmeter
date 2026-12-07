/**
 * PR #48 (Fable P2-B): recording a confirmed revoke in the account registry. A lagging server read is retried;
 * exhausting every attempt now throws instead of returning silently.
 */
import { describe, expect, it, vi } from "vitest";
import { recordRevocation } from "../src/tenant/TenantApp.js";
import { TenantApiError } from "../src/tenant/tenantApi.js";

const S = "0x2Fd4A6b8C0e1F3a5B7c9D1e3F5a7B9c1D3e5F7a9";
const lag = () => new TenantApiError(409, "not_revoked_on_chain");
const outcome = { sessionAddress: S } as never;

describe("recordRevocation", () => {
  it("retries a lagging chain read, then records without an error", async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(lag())
      .mockRejectedValueOnce(lag())
      .mockResolvedValueOnce(outcome);
    await expect(recordRevocation({ post } as never, S, { delayMs: 0 })).resolves.toBe(outcome);
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenLastCalledWith("/api/sessions/revoke", { sessionAddress: S });
  });

  it("throws an explicit error when every attempt still sees no revocation", async () => {
    const post = vi.fn().mockRejectedValue(lag());
    await expect(recordRevocation({ post } as never, S, { attempts: 24, delayMs: 0 })).rejects.toThrow(
      /did not see the revocation on chain after 24 attempts/,
    );
    expect(post).toHaveBeenCalledTimes(24);
  });

  it("rethrows any other server error immediately", async () => {
    const post = vi.fn().mockRejectedValue(new TenantApiError(500, "internal"));
    await expect(recordRevocation({ post } as never, S, { delayMs: 0 })).rejects.toThrow(/internal/);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
