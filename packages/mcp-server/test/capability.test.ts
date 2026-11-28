import { describe, expect, it } from "vitest";
import { parseProofmeterCapability } from "../src/capability.js";

describe("parseProofmeterCapability", () => {
  it("defaults unset to owner_live", () => {
    expect(parseProofmeterCapability(undefined)).toBe("owner_live");
    expect(parseProofmeterCapability("")).toBe("owner_live");
  });

  it("accepts explicit modes", () => {
    expect(parseProofmeterCapability("plugin_readonly")).toBe("plugin_readonly");
    expect(parseProofmeterCapability("owner_live")).toBe("owner_live");
  });

  it("fails closed on unknown values", () => {
    expect(() => parseProofmeterCapability("readonly")).toThrow(/unknown PROOFMETER_CAPABILITY/);
    expect(() => parseProofmeterCapability("claude")).toThrow(/unknown PROOFMETER_CAPABILITY/);
  });
});
