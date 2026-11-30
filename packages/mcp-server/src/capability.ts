/** Process execution policy. Distinct from PROOFMETER_RUNTIME and PROOFMETER_SIGNER. */
export type ProofmeterCapability = "plugin_readonly" | "plugin_session" | "owner_live";

/**
 * Fail closed on unknown values. Unset defaults to owner_live so existing Owner Live MCP
 * launches keep payment, lease and reconciliation behaviour.
 */
export function parseProofmeterCapability(raw: string | undefined): ProofmeterCapability {
  if (raw === undefined || raw === "") return "owner_live";
  if (raw === "plugin_readonly" || raw === "plugin_session" || raw === "owner_live") return raw;
  throw new Error(
    `unknown PROOFMETER_CAPABILITY ${raw} (expected plugin_readonly, plugin_session or owner_live)`,
  );
}

/**
 * plugin_readonly is the ordinary Claude / fallback plugin.
 * plugin_session is Codex Desktop only and requires its dedicated keystore session signer.
 * Owner Live MCP keeps keystore / anvil-unlocked with owner_live (unset defaults to owner_live).
 * Call before any mkdir, journal open, WAL, lease or tool registration.
 */
export function assertSignerCapabilityConsistency(
  signer: string | undefined,
  capabilityRaw: string | undefined,
  runtime?: string,
): ProofmeterCapability {
  const capability = parseProofmeterCapability(capabilityRaw);
  const mode = signer ?? "anvil-unlocked";

  if (mode === "readonly" && capability !== "plugin_readonly") {
    const got = capabilityRaw === undefined || capabilityRaw === "" ? "unset" : capabilityRaw;
    throw new Error(
      `PROOFMETER_SIGNER=readonly requires PROOFMETER_CAPABILITY=plugin_readonly (got ${got}). ` +
        `Refusing to start before any journal, WAL or lease access.`,
    );
  }
  if (capability === "plugin_readonly" && mode !== "readonly") {
    throw new Error(
      `PROOFMETER_CAPABILITY=plugin_readonly requires PROOFMETER_SIGNER=readonly (got ${mode})`,
    );
  }
  if (capability === "plugin_session") {
    if (runtime !== "codex") {
      throw new Error(
        `PROOFMETER_CAPABILITY=plugin_session is Codex-only (got runtime ${runtime ?? "unset"})`,
      );
    }
    if (mode !== "keystore") {
      throw new Error(
        `PROOFMETER_CAPABILITY=plugin_session requires PROOFMETER_SIGNER=keystore (got ${mode})`,
      );
    }
  }
  return capability;
}
