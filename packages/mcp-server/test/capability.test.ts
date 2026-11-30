import { describe, expect, it } from "vitest";
import { assertSignerCapabilityConsistency, parseProofmeterCapability } from "../src/capability.js";

describe("parseProofmeterCapability", () => {
  it("defaults unset to owner_live", () => {
    expect(parseProofmeterCapability(undefined)).toBe("owner_live");
    expect(parseProofmeterCapability("")).toBe("owner_live");
  });
  it("accepts explicit modes", () => {
    expect(parseProofmeterCapability("plugin_readonly")).toBe("plugin_readonly");
    expect(parseProofmeterCapability("plugin_session")).toBe("plugin_session");
    expect(parseProofmeterCapability("owner_live")).toBe("owner_live");
  });
  it("fails closed on unknown values", () => {
    expect(() => parseProofmeterCapability("readonly")).toThrow(/unknown PROOFMETER_CAPABILITY/);
    expect(() => parseProofmeterCapability("claude")).toThrow(/unknown PROOFMETER_CAPABILITY/);
  });
});

describe("assertSignerCapabilityConsistency", () => {
  it("allows readonly + plugin_readonly", () => {
    expect(assertSignerCapabilityConsistency("readonly", "plugin_readonly")).toBe("plugin_readonly");
  });
  it("rejects readonly + missing or incompatible capability", () => {
    expect(() => assertSignerCapabilityConsistency("readonly", undefined)).toThrow(
      /requires PROOFMETER_CAPABILITY=plugin_readonly/,
    );
    expect(() => assertSignerCapabilityConsistency("readonly", "")).toThrow(/got unset/);
    expect(() => assertSignerCapabilityConsistency("readonly", "owner_live")).toThrow(/got owner_live/);
    expect(() => assertSignerCapabilityConsistency("readonly", "plugin_session", "codex")).toThrow(
      /requires PROOFMETER_CAPABILITY=plugin_readonly/,
    );
  });
  it("keeps Owner Live signer combinations", () => {
    expect(assertSignerCapabilityConsistency(undefined, undefined)).toBe("owner_live");
    expect(assertSignerCapabilityConsistency("anvil-unlocked", undefined)).toBe("owner_live");
    expect(assertSignerCapabilityConsistency("anvil-unlocked", "owner_live")).toBe("owner_live");
    expect(assertSignerCapabilityConsistency("keystore", "owner_live")).toBe("owner_live");
    expect(assertSignerCapabilityConsistency("keystore", undefined)).toBe("owner_live");
  });
  it("rejects plugin_readonly with a live signer", () => {
    expect(() => assertSignerCapabilityConsistency("keystore", "plugin_readonly")).toThrow(
      /requires PROOFMETER_SIGNER=readonly/,
    );
    expect(() => assertSignerCapabilityConsistency("anvil-unlocked", "plugin_readonly")).toThrow(
      /requires PROOFMETER_SIGNER=readonly/,
    );
  });
  it("allows only Codex plus the keystore signer for plugin_session", () => {
    expect(assertSignerCapabilityConsistency("keystore", "plugin_session", "codex")).toBe("plugin_session");
    expect(() => assertSignerCapabilityConsistency("keystore", "plugin_session", "claude")).toThrow(
      /Codex-only/,
    );
    expect(() => assertSignerCapabilityConsistency("keystore", "plugin_session")).toThrow(/Codex-only/);
    expect(() => assertSignerCapabilityConsistency("anvil-unlocked", "plugin_session", "codex")).toThrow(
      /requires PROOFMETER_SIGNER=keystore/,
    );
    expect(() => assertSignerCapabilityConsistency("readonly", "plugin_session", "codex")).toThrow(
      /requires PROOFMETER_CAPABILITY=plugin_readonly/,
    );
  });
});
