/** Process execution policy. Distinct from PROOFMETER_RUNTIME and PROOFMETER_SIGNER. */
export type ProofmeterCapability = "plugin_readonly" | "owner_live";

/**
 * Fail closed on unknown values. Unset defaults to owner_live so existing Owner Live MCP
 * launches keep payment, lease and reconciliation behaviour.
 */
export function parseProofmeterCapability(raw: string | undefined): ProofmeterCapability {
  if (raw === undefined || raw === "") return "owner_live";
  if (raw === "plugin_readonly" || raw === "owner_live") return raw;
  throw new Error(`unknown PROOFMETER_CAPABILITY ${raw} (expected plugin_readonly or owner_live)`);
}
