/** Process execution policy. Distinct from PROOFMETER_RUNTIME and PROOFMETER_SIGNER. */
export type ProofmeterCapability = "plugin_readonly" | "plugin_session" | "owner_live";

export const PROOFMETER_CAPABILITIES: readonly ProofmeterCapability[] = [
  "plugin_readonly",
  "plugin_session",
  "owner_live",
];

/** Every MCP tool this server can register. */
export type ProofmeterToolName =
  | "list_services"
  | "get_budget"
  | "pay_and_call"
  | "recover_payment"
  | "get_receipts";

/** Tools that quote, sign, broadcast or recover a payment. Never exposed by a read-only capability. */
export const PAYMENT_TOOLS: readonly ProofmeterToolName[] = ["pay_and_call", "recover_payment"];

function unsupportedCapability(c: never): never {
  throw new Error(`unsupported ProofMeter capability ${String(c)}`);
}

/**
 * Fail closed: a missing, empty or unknown value never selects a capability. Owner Live MCP launches
 * must set PROOFMETER_CAPABILITY=owner_live explicitly; there is no default.
 */
export function parseProofmeterCapability(raw: string | undefined): ProofmeterCapability {
  if (raw === undefined || raw === "") {
    throw new Error(
      "PROOFMETER_CAPABILITY is required (plugin_readonly, plugin_session or owner_live); refusing to start",
    );
  }
  return assertKnownCapability(raw);
}

/** Runtime check for values that bypassed the type system (e.g. JS callers, JSON). */
export function assertKnownCapability(value: unknown): ProofmeterCapability {
  if (typeof value === "string" && (PROOFMETER_CAPABILITIES as readonly string[]).includes(value)) {
    return value as ProofmeterCapability;
  }
  throw new Error(
    `unknown PROOFMETER_CAPABILITY ${String(value)} (expected plugin_readonly, plugin_session or owner_live)`,
  );
}

/**
 * Explicit tool allowlist per capability, in registration order. A capability is never granted a tool
 * because it is "not read-only": every capability lists its tools here.
 */
export function allowedTools(capability: ProofmeterCapability): readonly ProofmeterToolName[] {
  switch (capability) {
    case "plugin_readonly":
      return ["list_services", "get_budget", "get_receipts"];
    case "plugin_session":
      return ["list_services", "get_budget", "pay_and_call", "recover_payment", "get_receipts"];
    case "owner_live":
      return ["list_services", "get_budget", "pay_and_call", "recover_payment", "get_receipts"];
    default:
      return unsupportedCapability(capability);
  }
}

/**
 * Whether the capability owns a writable payment journal, session lease and startup reconciliation.
 * false means the journal is never opened (receipts are read through a read-only SQLite handle).
 */
export function usesPaymentJournal(capability: ProofmeterCapability): boolean {
  switch (capability) {
    case "plugin_readonly":
      return false;
    case "plugin_session":
      return true;
    case "owner_live":
      return true;
    default:
      return unsupportedCapability(capability);
  }
}

/**
 * plugin_readonly is the ordinary Claude / fallback plugin.
 * plugin_session is Codex Desktop only and requires its dedicated keystore session signer.
 * Owner Live MCP keeps keystore / anvil-unlocked and must set PROOFMETER_CAPABILITY=owner_live.
 * Call before any mkdir, journal open, WAL, lease or tool registration.
 */
export function assertSignerCapabilityConsistency(
  signer: string | undefined,
  capabilityRaw: string | undefined,
  runtime?: string,
): ProofmeterCapability {
  const mode = signer ?? "anvil-unlocked";
  const unset = capabilityRaw === undefined || capabilityRaw === "";
  const readonlyMismatch = (got: string) =>
    new Error(
      `PROOFMETER_SIGNER=readonly requires PROOFMETER_CAPABILITY=plugin_readonly (got ${got}). ` +
        `Refusing to start before any journal, WAL or lease access.`,
    );

  // readonly signer + unset keeps its specific diagnostic; every other unset value is "required".
  if (mode === "readonly" && unset) throw readonlyMismatch("unset");
  const capability = parseProofmeterCapability(capabilityRaw);
  if (mode === "readonly" && capability !== "plugin_readonly") throw readonlyMismatch(capability);

  switch (capability) {
    case "plugin_readonly":
      if (mode !== "readonly") {
        throw new Error(
          `PROOFMETER_CAPABILITY=plugin_readonly requires PROOFMETER_SIGNER=readonly (got ${mode})`,
        );
      }
      return capability;
    case "plugin_session":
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
      return capability;
    case "owner_live":
      // unchanged: owner_live accepts anvil-unlocked and keystore (readonly rejected above)
      return capability;
    default:
      return unsupportedCapability(capability);
  }
}

/** Optional per-process payment signature fuse (PROOFMETER_MAX_SIGNATURES_PER_PROCESS). Unset: no limit. */
export function maxSignaturesFromEnv(raw: string | undefined): { maxSignatures?: number } {
  if (raw === undefined || raw === "") return {};
  const n = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isInteger(n) || n < 1 || n > 1000)
    throw new Error("PROOFMETER_MAX_SIGNATURES_PER_PROCESS must be an integer from 1 to 1000");
  return { maxSignatures: n };
}
