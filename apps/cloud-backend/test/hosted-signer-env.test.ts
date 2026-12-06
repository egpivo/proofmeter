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

describe("production activation set: applied together, never through an invalid intermediate state", () => {
  const SET = {
    HOSTED_SIGNER_KEK: KEK,
    HOSTED_SIGNER_LIVE_CHAIN: "44005",
    HOSTED_MAX_SIGNATURES: "1",
  } as const;
  type K = keyof typeof SET;
  const perms = (a: K[]): K[][] =>
    a.length <= 1
      ? [a]
      : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));

  it("the full set at once (one `wrangler secret bulk` version) is valid and exactly the demo policy", () => {
    expect(parseHostedSignerEnv(SET)?.policy).toEqual({
      maxAmountRaw: 10_000n,
      maxFeeWei: 2_000_000_000_000_000n,
      maxSignatures: 1,
      liveSigningEnabledFor: 44005,
    });
  });

  it("one at a time: any order not starting with the KEK passes through a configuration that stops startup", () => {
    const invalid: string[] = [];
    const loose: string[] = [];
    for (const order of perms(Object.keys(SET) as K[])) {
      const env: Partial<Record<K, string>> = {};
      for (const k of order.slice(0, -1)) {
        env[k] = SET[k];
        let p: ReturnType<typeof parseHostedSignerEnv>;
        try {
          p = parseHostedSignerEnv(env);
        } catch {
          invalid.push(order.join(">"));
          break;
        }
        // live signing on with the fuse still at its default (50), not the intended 1
        if (p?.policy.liveSigningEnabledFor && p.policy.maxSignatures !== 1) loose.push(order.join(">"));
      }
    }
    // 4 of 6 orders hit an invalid state (a HOSTED_* setting before the KEK)
    expect(invalid).toHaveLength(4);
    // of the two KEK-first orders, one passes through "live + fuse 50"
    expect(loose).toEqual(["HOSTED_SIGNER_KEK>HOSTED_SIGNER_LIVE_CHAIN>HOSTED_MAX_SIGNATURES"]);
  });
});
