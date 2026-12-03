/** Registration outcome mapping: the server's T5 answer is authoritative; only transient errors retry. */
import type { Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { createRegister } from "../src/tenant/register.js";
import { type TenantApi, TenantApiError } from "../src/tenant/tenantApi.js";

const TX = "0x558504f33142128b910c2dd8aa6d7760fce4fae59a8ff4888f6e09289de38783" as Hex;

const api = (post: () => Promise<unknown>, me: unknown = { vault: null }) => {
  const a = { post: vi.fn(post), get: vi.fn(async () => me) };
  return a as unknown as TenantApi & { post: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
};
const fail = (status: number, code: string) => async () => {
  throw new TenantApiError(status, code);
};

describe("createRegister", () => {
  it("success → registered and reload", async () => {
    const reload = vi.fn();
    const a = api(async () => ({}));
    expect(await createRegister(a, reload)(TX)).toBe("registered");
    expect(a.post).toHaveBeenCalledWith("/api/onboarding/vault", { deployTx: TX });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("server deploy_not_confirmed (T5) → not_final: keep waiting, no reload", async () => {
    const reload = vi.fn();
    expect(await createRegister(api(fail(409, "deploy_not_confirmed")), reload)(TX)).toBe("not_final");
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([500, 502, 503, 429])(
    "HTTP %i is temporary (retry with backoff), not a permanent failure",
    async (s) => {
      expect(await createRegister(api(fail(s, "x")), vi.fn())(TX)).toBe("unavailable");
    },
  );

  it("network error is temporary", async () => {
    const r = createRegister(
      api(async () => {
        throw new TypeError("Failed to fetch");
      }),
      vi.fn(),
    );
    expect(await r(TX)).toBe("unavailable");
  });

  it.each(["deploy_invalid", "runtime_mismatch", "owner_mismatch", "wrong_chain"])(
    "permanent refusal %s stops and is shown",
    async (code) => {
      await expect(createRegister(api(fail(422, code)), vi.fn())(TX)).rejects.toMatchObject({ code });
    },
  );

  it("already registered by THIS tenant from THIS tx (e.g. another tab) → registered", async () => {
    const reload = vi.fn();
    const a = api(fail(409, "vault_already_registered"), {
      vault: { deployTx: TX.toUpperCase().replace("0X", "0x") },
    });
    expect(await createRegister(a, reload)(TX)).toBe("registered");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("already registered but not this tenant's tx → permanent refusal, never shown as success", async () => {
    const reload = vi.fn();
    const a = api(fail(409, "deploy_tx_already_registered"), { vault: null });
    await expect(createRegister(a, reload)(TX)).rejects.toMatchObject({
      code: "deploy_tx_already_registered",
    });
    expect(reload).not.toHaveBeenCalled();
  });
});
