import { describe, expect, it } from "vitest";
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

  it("valid multi-tenant combinations", () => {
    expect(resolveApprovalConfig({}, true)).toBeUndefined();
    expect(resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB }, true)).toEqual({
      dbPath: DB,
      requireApproval: false,
    });
    expect(
      resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB, PROOFMETER_REQUIRE_APPROVAL: "0" }, true),
    ).toEqual({ dbPath: DB, requireApproval: false });
    expect(
      resolveApprovalConfig({ PROOFMETER_APPROVALS_DB: DB, PROOFMETER_REQUIRE_APPROVAL: "1" }, true),
    ).toEqual({ dbPath: DB, requireApproval: true });
  });
});
