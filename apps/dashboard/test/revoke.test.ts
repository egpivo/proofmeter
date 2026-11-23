import { describe, expect, it } from "vitest";
import { formatUnits } from "../src/format.js";
import { checkRevokeAuthorization } from "../src/revoke.js";

const OWNER = "0x2C58AfB04FD526618F06006C39EE5923b546C716";
const base = {
  hasInjectedWallet: true,
  walletChainId: 44005,
  expectedChainId: 44005,
  connected: OWNER,
  vaultOwner: OWNER,
  confirmed: true,
};

describe("revoke authorization gate (15)", () => {
  it("allows only the Owner on the expected chain with confirmation", () => {
    expect(checkRevokeAuthorization(base)).toEqual({ ok: true });
    expect(checkRevokeAuthorization({ ...base, connected: OWNER.toLowerCase() })).toEqual({ ok: true });
  });
  it("rejects a non-owner account", () => {
    const r = checkRevokeAuthorization({ ...base, connected: "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA" });
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("not PolicyVault.owner()") });
  });
  it("rejects a missing wallet, wrong chain, unknown owner and unconfirmed action", () => {
    expect(checkRevokeAuthorization({ ...base, hasInjectedWallet: false }).ok).toBe(false);
    expect(checkRevokeAuthorization({ ...base, walletChainId: 1 }).ok).toBe(false);
    expect(checkRevokeAuthorization({ ...base, vaultOwner: undefined }).ok).toBe(false);
    expect(checkRevokeAuthorization({ ...base, connected: undefined }).ok).toBe(false);
    expect(checkRevokeAuthorization({ ...base, confirmed: false })).toEqual({
      ok: false,
      reason: "Revocation was not confirmed.",
    });
  });
});

describe("formatUnits", () => {
  it("formats raw 6-decimal amounts", () => {
    expect(formatUnits("10000", 6)).toBe("0.010000");
    expect(formatUnits("30000000", 6)).toBe("30.000000");
    expect(formatUnits("0", 6)).toBe("0.000000");
  });
});
