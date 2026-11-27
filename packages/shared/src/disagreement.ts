import { z } from "zod";

/**
 * H6 disagreement ledger: record types and classification (HARNESS_ENGINEERING §7).
 *
 * A disagreement is a CONFIRMED conflict between two sources about the same payment, for example the RPC
 * and the explorer reporting different Receipt fields. It is evidence for audit and future research only: it
 * is never used for online learning, adaptive policy or automated punishment, and it never authorizes a
 * payment. Unavailable or pending evidence, ambiguous broadcasts and policy denials are NOT disagreements.
 */
export const DISAGREEMENT_SCHEMA_VERSION = "proofmeter.disagreement/v1" as const;
export const RECOVERY_SCHEMA_VERSION = "proofmeter.recovery/v1" as const;

export const DISAGREEMENT_TYPES = [
  /** Provider: RPC-verified settlement evidence vs the explorer index (H5). */
  "rpc_vs_explorer",
  /** Provider: a client's payment claim (requestId + txHash) vs what the chain shows. */
  "agent_claim_vs_chain",
  /** Agent: the Provider's audit or claim answer vs the Agent's own chain read. */
  "provider_vs_chain",
  /** Reserved for the optional future Guardian phase. Not produced in this phase. */
  "guardian_vote_split",
] as const;
export type DisagreementType = (typeof DISAGREEMENT_TYPES)[number];

/** How an evidence event is classified. Only `disagreement` goes into the disagreement ledger. */
export type EvidenceClass =
  /** Evidence missing, lagging or a source temporarily unavailable: wait, never a failure. */
  | "unavailable_or_pending"
  /** The payment may or may not be on chain (lost acknowledgement, no receipt yet): reconcile, never re-pay. */
  | "ambiguous_broadcast"
  /** Two sources confirmed different facts about the same payment. */
  | "disagreement"
  /** A policy refusal (caps, revocation, velocity, wrong chain...): an ordinary denial, not a disagreement. */
  | "policy_denial";

const AMBIGUOUS = new Set([
  "broadcast_unknown",
  "confirmation_timeout",
  "payment_pending",
  "payment_not_confirmed",
  "receipt_disappeared",
  "nonce_consumer_unidentified",
]);
const UNAVAILABLE = new Set([
  "rpc_unavailable",
  "provider_unavailable",
  "verification_unavailable",
  "finality_unavailable",
  "settlement_evidence_pending",
  "provider_settlement_evidence_pending",
  "provider_claim_pending",
  "session_busy",
]);
const DISAGREEMENT = new Set([
  "settlement_evidence_disagreement",
  "audit_mismatch",
  "provider_rejected_claim",
  "payment_verification_failed",
]);

/** Classifies a reason code. Unknown codes default to `policy_denial`, never to `disagreement`. */
export function classifyEvidence(reasonCode: string): EvidenceClass {
  const base = reasonCode.split(":")[0] as string;
  if (DISAGREEMENT.has(base)) return "disagreement";
  if (AMBIGUOUS.has(base)) return "ambiguous_broadcast";
  if (UNAVAILABLE.has(base) || base.startsWith("explorer_")) return "unavailable_or_pending";
  return "policy_denial";
}

const SourceSchema = z.object({
  /** Role in the disagreement: which side said what. */
  role: z.enum(["expected", "observed"]),
  /** Kind of source: rpc, explorer, provider, agent, chain. */
  kind: z.enum(["rpc", "explorer", "provider", "agent", "chain"]),
  /** Stable identity: an RPC/explorer origin (no credentials), a component name, or an address. */
  identity: z.string().min(1),
});
const FieldSchema = z.object({ field: z.string().min(1), expected: z.string(), observed: z.string() });

export const DisagreementInputSchema = z.object({
  type: z.enum(DISAGREEMENT_TYPES),
  /** Groups records about the same payment across components (here: the requestId, lowercase). */
  correlationId: z.string().min(1),
  requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  txHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  chainId: z.number().int().positive(),
  vault: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  /** Who recorded it (provider-api, mcp-agent:<runtime>). */
  recordedBy: z.string().min(1),
  sources: z.array(SourceSchema).min(2),
  fields: z.array(FieldSchema),
  /** The reason code that caused the record, e.g. "settlement_evidence_disagreement". */
  reasonCode: z.string().min(1),
  /** References only (tx hashes, endpoints, check ids). Never keys, passwords or prompts. */
  evidenceRefs: z.array(z.string()).default([]),
  observedAt: z.number().int().positive().optional(),
});
export type DisagreementInput = z.input<typeof DisagreementInputSchema>;

export interface DisagreementRecord {
  schema: typeof DISAGREEMENT_SCHEMA_VERSION;
  id: string;
  type: DisagreementType;
  correlationId: string;
  requestId: string;
  txHash: string | null;
  chainId: number;
  vault: string;
  recordedBy: string;
  sources: z.infer<typeof SourceSchema>[];
  fields: z.infer<typeof FieldSchema>[];
  reasonCode: string;
  evidenceRefs: string[];
  observedAt: number;
  /** Derived from the append-only resolution history: the latest entry wins, nothing is overwritten. */
  status: "unresolved" | "resolved";
  resolutions: DisagreementResolution[];
}

export interface DisagreementResolution {
  at: number;
  status: "resolved" | "unresolved";
  /** How it was settled, e.g. "explorer_caught_up", "operator_review". */
  resolution: string;
  evidenceRefs: string[];
  resolvedBy: string;
  /** Always false: resolving a disagreement never authorizes (another) payment. */
  authorizesPayment: false;
}

/** Ambiguous-broadcast recovery evidence (not a disagreement): how an unknown outcome was settled. */
export interface RecoveryInput {
  requestId: string;
  txHash: string;
  chainId: number;
  vault: string;
  recordedBy: string;
  /** e.g. "broadcast_unknown". */
  fromState: string;
  /** e.g. "delivered". */
  toState: string;
  /** e.g. "receipt_by_original_hash". */
  method: string;
  evidenceRefs?: string[];
}

/** Recording a disagreement must never change a fail-closed decision: errors are swallowed and reported. */
export interface DisagreementSink {
  record(d: DisagreementInput): string | undefined;
  recordRecovery?(r: RecoveryInput): void;
}

export function safeRecord(sink: DisagreementSink | undefined, d: DisagreementInput): string | undefined {
  if (!sink) return undefined;
  try {
    return sink.record(d);
  } catch {
    return undefined; // the decision (hold / no delivery) has already been made and stands
  }
}

/** Strips credentials, path, query and fragment from a URL used as a source identity. */
export function sourceIdentity(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "invalid-url";
  }
}
