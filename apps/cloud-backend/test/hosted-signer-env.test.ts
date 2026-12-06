import { describe, expect, it } from "vitest";
import { parseHostedSignerEnv } from "../src/hosted-signer-env.js";

const KEK = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

describe("hosted signer configuration (Option B): off by default, strict when on", () => {
  it("is off without HOSTED_SIGNER_KEK", () => {
    expect(parseHostedSignerEnv({})).toBeUndefined();
    expect(parseHostedSignerEnv({ HOSTED_SIGNER_KEK: "" })).toBeUndefined();
  });
  it("refuses partial configuration without the KEK", () => {
    expect(() => parseHostedSignerEnv({ HOSTED_MAX_PAYMENT_RAW: "1" })).toThrow(/require HOSTED_SIGNER_KEK/);
    expect(() => parseHostedSignerEnv({ HOSTED_SIGNER_LIVE_CHAIN: "44005" })).toThrow();
  });
  it("defaults: plugin ceilings, live signing NOT enabled", () => {
    const c = parseHostedSignerEnv({ HOSTED_SIGNER_KEK: KEK });
    expect(c?.kekId).toBe("k1");
    expect(c?.policy).toEqual({
      maxAmountRaw: 10_000n,
      maxFeeWei: 2_000_000_000_000_000n,
      maxSignatures: 50,
    });
  });
  it("live signing only with exactly 44005", () => {
    expect(
      parseHostedSignerEnv({ HOSTED_SIGNER_KEK: KEK, HOSTED_SIGNER_LIVE_CHAIN: "44005" })?.policy
        .liveSigningEnabledFor,
    ).toBe(44005);
    for (const v of ["1", "31337", "44005 ", "true"])
      expect(() => parseHostedSignerEnv({ HOSTED_SIGNER_KEK: KEK, HOSTED_SIGNER_LIVE_CHAIN: v })).toThrow();
  });
  it("rejects malformed limits", () => {
    for (const v of ["0", "-1", "1e3", "abc", ""])
      expect(() => parseHostedSignerEnv({ HOSTED_SIGNER_KEK: KEK, HOSTED_MAX_PAYMENT_RAW: v })).toThrow();
    expect(() => parseHostedSignerEnv({ HOSTED_SIGNER_KEK: KEK, HOSTED_MAX_SIGNATURES: "10001" })).toThrow();
  });
});
