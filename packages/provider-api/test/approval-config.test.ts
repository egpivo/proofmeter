import { describe, expect, it } from "vitest";
import { buildProviderApp } from "../src/app.js";
import { resolveApprovalConfig } from "../src/approval-config.js";

const DB = "/var/lib/pm/approvals.sqlite";

describe("P1 approval startup configuration (fail-closed)", () => {
  it("REQUIRE_APPROVAL=1 without APPROVALS_DB refuses to start", () => {
    expect(() => resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: "1" }, true)).toThrow(
      /requires PROOFMETER_APPROVALS_DB/,
    );
    expect(() =>
      resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: "1", PROOFMETER_APPROVALS_DB: "  " }, true),
    ).toThrow(/must not be empty/);
  });

  it("an unrecognised REQUIRE_APPROVAL value refuses to start instead of meaning off", () => {
    for (const v of ["true", "yes", "on", "", " 1"])
      expect(() =>
        resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: v, PROOFMETER_APPROVALS_DB: DB }, true),
      ).toThrow(/must be unset, 0 or 1/);
  });

  it("approval settings in single-vault mode refuse to start instead of being ignored", () => {
    expect(() => resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: "1" }, false)).toThrow(/multi-tenant/);
    expect(() => resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB }, false)).toThrow(/multi-tenant/);
    expect(resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: "0" }, false)).toBeUndefined();
    expect(resolveApprovalConfig({}, false)).toBeUndefined();
  });

  it("an approval store without REQUIRE_APPROVAL=1 is ambiguous and refuses to start", () => {
    expect(() => resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB }, true)).toThrow(/is not 1/);
    expect(() =>
      resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB, PROOFMETER_REQUIRE_APPROVAL: "0" }, true),
    ).toThrow(/is not 1/);
  });

  it("default is autonomous (no approval); 1 + store enables it", () => {
    expect(resolveApprovalConfig({}, true)).toBeUndefined();
    expect(resolveApprovalConfig({ PROOFMETER_REQUIRE_APPROVAL: "0" }, true)).toBeUndefined();
    expect(
      resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB, PROOFMETER_REQUIRE_APPROVAL: "1" }, true),
    ).toEqual({ dbPath: DB, requireApproval: true });
  });
});

describe("buildProviderApp approval options", () => {
  const base = {
    cfg: { chainId: 31337 },
    publicClient: {},
    serviceId: `0x${"11".repeat(32)}`,
    dbPath: ":memory:",
  };
  it("a non-boolean requireApproval is refused", () => {
    expect(() => buildProviderApp({ ...base, requireApproval: "1" } as never)).toThrow(/must be a boolean/);
  });
  it("requireApproval without a store or outside multi-tenant mode is refused", () => {
    expect(() => buildProviderApp({ ...base, requireApproval: true } as never)).toThrow(/multi-tenant/);
    expect(() => buildProviderApp({ ...base, requireApproval: true, multiVault: {} } as never)).toThrow(
      /approval store/,
    );
  });
});
