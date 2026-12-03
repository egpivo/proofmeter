/**
 * Explicit allowlist for the MCP child process. Nothing else from the parent environment is passed
 * (no cloud credentials, tokens, RPC keys or unrelated secrets).
 */
export const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "PROOFMETER_RUNTIME",
  "PROOFMETER_CAPABILITY",
  "PROOFMETER_SESSION_ADDRESS",
  "PROOFMETER_NETWORK_JSON",
  "PROOFMETER_PROVIDER_URL",
  "PROOFMETER_SIGNER",
  "PROOFMETER_KEYSTORE_PATH",
  "PROOFMETER_KEYSTORE_PASSWORD_FILE",
  "PROOFMETER_ENABLE_LIVE_SIGNING",
  "PROOFMETER_MAX_PAYMENT_RAW",
  "PROOFMETER_MAX_FEE_WEI",
  "MCP_DB",
  "PROOFMETER_DISAGREEMENT_DB",
  "OPS_DB",
  "PROOFMETER_SESSION_REGISTRY_DIR",
] as const;

export function childEnv(src: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CHILD_ENV_ALLOWLIST) {
    const v = src[k];
    if (typeof v === "string") out[k] = v;
  }
  out.PROOFMETER_RUNTIME ??= "claude";
  // This child is the per-run Owner Live MCP. The server has no capability default, so declare it.
  out.PROOFMETER_CAPABILITY = "owner_live";
  return out;
}
