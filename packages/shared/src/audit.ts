import { z } from "zod";
import type { NetworkConfig } from "./config.js";
import type { Check, VerificationResult } from "./verify.js";

export const AUDIT_SCHEMA_VERSION = "proofmeter.audit/v1" as const;

const CheckSchema = z.object({ id: z.string(), ok: z.boolean(), detail: z.string() });

export const SETTLEMENT_EVIDENCE_SCHEMA = "proofmeter.settlement-evidence/v1" as const;

export const SETTLEMENT_EVIDENCE_INTERPRETATION =
  "Two read paths, the configured RPC and an explorer index, reported the same transaction, block, Receipt and Transfer. This is corroboration between two observers, not consensus or finality; both can be wrong together." as const;

export const EXPLORER_CHAIN_IDENTITY_NOTE =
  "Not independently verified: the explorer API exposes no chain id, and its page configuration is not chain evidence. Chain identity comes from the RPC (eth_chainId and the transaction chainId)." as const;

export const SettlementEvidenceSchema = z.object({
  schema: z.literal(SETTLEMENT_EVIDENCE_SCHEMA),
  rpc: z.object({ blockNumber: z.string(), blockHash: z.string(), recheckedBeforeDelivery: z.boolean() }),
  explorer: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("agree"),
      origin: z.string(),
      adapter: z.string(),
      checkedAt: z.string(),
      comparedFields: z.array(z.string()),
      chainIdentity: z.literal("not_independently_verified"),
      chainIdentityNote: z.string(),
    }),
    /** Local/test deployments without an explorer. Never allowed on Aevum. */
    z.object({ status: z.literal("not_configured") }),
  ]),
  interpretation: z.string(),
});
export type SettlementEvidence = z.infer<typeof SettlementEvidenceSchema>;

export const AuditRecordSchema = z.object({
  schemaVersion: z.literal(AUDIT_SCHEMA_VERSION),
  network: z.object({ name: z.string(), chainId: z.number() }),
  vault: z.string(),
  token: z.string(),
  transactionHash: z.string(),
  blockNumber: z.string(),
  owner: z.string(),
  session: z.string(),
  serviceId: z.string(),
  requestId: z.string(),
  payee: z.string(),
  amountRaw: z.string(),
  serviceVersion: z.number(),
  appliedTier: z.number(),
  dataWatermark: z.string(),
  sessionGeneration: z.string(),
  timestamp: z.string(),
  matchingTokenTransfer: z.object({
    token: z.string(),
    from: z.string(),
    to: z.string(),
    valueRaw: z.string(),
    logIndex: z.number(),
  }),
  verificationChecks: z.array(CheckSchema),
  deliveryMetadata: z.object({
    recordedBy: z.string(),
    resource: z.string(),
    quoteIssuedAt: z.string(),
    deliveredAt: z.string(),
    contentSha256: z.string(),
    contentType: z.string(),
  }),
  evidence: z.object({
    onchainProves: z.array(z.string()),
    offchainRecorded: z.array(z.string()),
    unverified: z.array(z.string()),
  }),
  limitations: z.array(z.string()),
  /**
   * H5 settlement-evidence provenance. Optional so historical (pre-H5, RPC-only) audits such as M1 stay
   * valid and are never retroactively marked as explorer-verified.
   */
  settlementEvidence: SettlementEvidenceSchema.optional(),
});
export type AuditRecord = z.infer<typeof AuditRecordSchema>;

export const ONCHAIN_PROVES = [
  "A PolicyVault Receipt event was emitted by the configured vault in a successful transaction on this chain.",
  "The vault transferred exactly amountRaw of the token from the vault to the payee in the same transaction.",
  "At execution time the session key was valid, the service was allowlisted, and price/version matched the registry.",
  "The payment passed the per-tx, session, owner and velocity caps and used a requestId never used before in this vault.",
] as const;

export const OFFCHAIN_RECORDED = [
  "Which resource the provider delivered for this requestId, and when (deliveryMetadata).",
  "The SHA-256 of the delivered response body, as computed by the provider (deliveryMetadata.contentSha256).",
  "When the provider issued the HTTP 402 quote (deliveryMetadata.quoteIssuedAt).",
] as const;

export const UNVERIFIED = [
  "Correctness, freshness or quality of the delivered data. A payment Receipt proves payment and authorization, not API data correctness.",
  "That the provider actually sent the body it hashed; the client should compare contentSha256 with what it received.",
  "The identity of the runtime (e.g. Claude or Codex) behind a session key beyond control of that key.",
] as const;

export const LIMITATIONS = [
  "x402-style flow, not an official x402 facilitator integration.",
  "Delivery metadata is self-reported by the provider and is not anchored on-chain.",
  "Tier is reported as applied by the vault; attestation inputs are not re-verified here.",
] as const;

export interface DeliveryInfo {
  recordedBy: string;
  resource: string;
  quoteIssuedAt: string;
  deliveredAt: string;
  contentSha256: string;
  contentType: string;
}

export function buildAudit(
  cfg: NetworkConfig,
  v: VerificationResult,
  extraChecks: Check[],
  delivery: DeliveryInfo,
  settlementEvidence?: SettlementEvidence,
): AuditRecord {
  if (v.status !== "verified" || !v.receipt || !v.transfer || v.blockNumber === undefined) {
    throw new Error("cannot build an audit record from an unverified payment");
  }
  const r = v.receipt;
  const t = v.transfer;
  return AuditRecordSchema.parse({
    schemaVersion: AUDIT_SCHEMA_VERSION,
    network: { name: cfg.name, chainId: cfg.chainId },
    vault: cfg.vault,
    token: cfg.token,
    transactionHash: v.txHash,
    blockNumber: v.blockNumber.toString(),
    owner: r.owner,
    session: r.session,
    serviceId: r.serviceId,
    requestId: r.requestId,
    payee: r.payee,
    amountRaw: r.amountRaw.toString(),
    serviceVersion: r.serviceVersion,
    appliedTier: r.appliedTier,
    dataWatermark: r.dataWatermark,
    sessionGeneration: r.sessionGeneration.toString(),
    timestamp: r.timestamp.toString(),
    matchingTokenTransfer: {
      token: t.token,
      from: t.from,
      to: t.to,
      valueRaw: t.valueRaw.toString(),
      logIndex: t.logIndex,
    },
    verificationChecks: [...v.checks, ...extraChecks],
    deliveryMetadata: delivery,
    evidence: {
      onchainProves: [...ONCHAIN_PROVES],
      offchainRecorded: [...OFFCHAIN_RECORDED],
      unverified: [...UNVERIFIED],
    },
    limitations: [...LIMITATIONS],
    ...(settlementEvidence ? { settlementEvidence } : {}),
  });
}
