/**
 * P1 approval configuration of the standalone Provider. Fail-closed: a security setting that cannot take
 * effect stops startup instead of being ignored.
 * Owner approval is OFF by default (autonomous payments within the PolicyVault's on-chain limits).
 *   PROOFMETER_REQUIRE_APPROVAL   unset or "0": off; "1": per-payment Owner approval (intents + backstop)
 *   PROOFMETER_APPROVALS_DB       the approval store; required with "1", refused otherwise (it would do nothing)
 * Both multi-tenant mode only.
 */
export type ApprovalConfig = { dbPath: string; requireApproval: boolean } | undefined;

export function resolveApprovalConfig(
  env: Record<string, string | undefined>,
  multiTenant: boolean,
): ApprovalConfig {
  const flag = env.PROOFMETER_REQUIRE_APPROVAL;
  const db = env.PROOFMETER_APPROVALS_DB;
  if (flag !== undefined && flag !== "0" && flag !== "1")
    throw new Error("PROOFMETER_REQUIRE_APPROVAL must be unset, 0 or 1");
  if (db !== undefined && db.trim() === "") throw new Error("PROOFMETER_APPROVALS_DB must not be empty");
  const require = flag === "1";
  if (!multiTenant) {
    if (require || db)
      throw new Error(
        "Owner approvals (PROOFMETER_APPROVALS_DB / PROOFMETER_REQUIRE_APPROVAL) need multi-tenant mode",
      );
    return undefined;
  }
  if (require && !db) throw new Error("PROOFMETER_REQUIRE_APPROVAL=1 requires PROOFMETER_APPROVALS_DB");
  if (!require && db)
    throw new Error("PROOFMETER_APPROVALS_DB is set but PROOFMETER_REQUIRE_APPROVAL is not 1");
  return require && db ? { dbPath: db, requireApproval: true } : undefined;
}
