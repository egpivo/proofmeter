import { z } from "zod";

/**
 * Structured payment outcome envelope shared by the MCP server and the Provider (Issue #13 §4).
 * Every blocked, failed or pending payment is reported with a stable reason code, a stage, whether a
 * retry can help, and the transaction state. A pending/ambiguous outcome always says
 * `doNotSubmitAnotherPayment: true`: a timeout is never reported as a failed payment.
 */
export const OUTCOME_SCHEMA_VERSION = "proofmeter.outcome/v1";

/** Journal / transaction states. `cross_verified` is reserved for Provider RPC+explorer checks (H5). */
export const TRANSACTION_STATES = [
  "not_signed",
  "quoted",
  "validated",
  "simulated",
  "signed",
  "broadcast_unknown",
  "pending",
  "confirmed",
  "rpc_verified",
  "cross_verified",
  "delivered",
  "rejected",
  "reverted",
  /** Proven non-payment (reverted receipt, final, canonical, requestId unused): retry with the SAME requestId. */
  "retry_ready",
  "reconciliation_required",
] as const;
export type TransactionState = (typeof TRANSACTION_STATES)[number];

export const OUTCOME_STATUSES = [
  "blocked",
  "failed",
  "pending",
  "reconciliation_required",
  "delivered",
] as const;
export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number];

export const OUTCOME_STAGES = [
  "preflight",
  "simulation",
  "signing",
  "broadcast",
  "confirmation",
  "provider",
  "reconciliation",
] as const;
export type OutcomeStage = (typeof OUTCOME_STAGES)[number];

/**
 * Policy denials that waiting cannot fix. They never carry a retry estimate and are never retryable.
 * Contract error names are used verbatim so on-chain and off-chain codes match.
 */
export const PERMANENT_REASONS = new Set<string>([
  "InvalidSession",
  "SessionRevoked",
  "SessionExpired",
  "ServiceNotAllowed",
  "PerTxCapExceeded",
  "SessionCapExceeded",
  "OwnerCapExceeded",
  "DuplicateRequestId",
  "InsufficientVaultBalance",
  "ServiceUnavailable",
  "PriceMismatch",
  "ServiceVersionMismatch",
  "payee_mismatch",
  "wrong_chain",
  "wrong_vault",
  "wrong_token",
  "unsupported_method",
  "inconsistent_requirement",
  "malformed_payment_requirement",
  "expected_http_402",
  "invalid_resource",
  "resource_mismatch",
  "amount_above_caller_limit",
  "signing_not_allowed",
  "simulation_failed",
  "tx_reverted",
  // provider-side
  "unknown_request_id",
  "request_id_bound_to_other_resource",
  "request_id_already_claimed",
  "tx_already_claimed",
  "payment_verification_failed",
  "invalid_payment_headers",
  "invalid_symbol",
  // P1 Owner approval: decided by the Owner, or no longer matching; a new quote is needed
  "approval_rejected",
  "approval_expired",
  "approval_mismatch",
  "approval_already_consumed",
]);

/** Transient conditions where retrying the same call later can help (nothing was signed). */
export const RETRYABLE_REASONS = new Set<string>([
  "VelocityCapExceeded",
  "rpc_unavailable",
  "provider_unavailable",
  "verification_unavailable",
  /** Another process of the same session holds the payment lease; nothing was quoted or signed. */
  "session_busy",
  /** Hosted runtime: not enough outbound requests left in this invocation to sign and broadcast; nothing signed. */
  "request_budget_exhausted",
  /** P1: the Owner has not approved this payment yet; the same quote is reused once approved. */
  "approval_required",
  /** P1: the approval service could not be read; nothing was signed. */
  "approval_unavailable",
]);

/** Ambiguous or in-flight payment conditions: wait / reconcile, never pay again. */
export const PENDING_REASONS = new Set<string>([
  "broadcast_unknown",
  "confirmation_timeout",
  "payment_pending",
  "payment_not_confirmed",
  "provider_claim_pending",
  /** H5: explorer evidence missing, lagging or temporarily unavailable; the payment stands. */
  "settlement_evidence_pending",
  "provider_settlement_evidence_pending",
  "unresolved_payment_exists",
  "reverted_awaiting_finality",
  "nonce_consumed_awaiting_finality",
  "nonce_consumer_unidentified",
  "finality_unavailable",
  "receipt_disappeared",
  "retry_ready",
]);

export const PaymentOutcomeSchema = z.object({
  schema: z.literal(OUTCOME_SCHEMA_VERSION),
  status: z.enum(OUTCOME_STATUSES),
  reasonCode: z.string().min(1),
  stage: z.enum(OUTCOME_STAGES),
  retryable: z.boolean(),
  /** Derived estimate (velocity decay only). Not a guarantee. */
  estimatedRetryAfterSec: z.number().int().nonnegative().optional(),
  requestId: z.string().optional(),
  txHash: z.string().optional(),
  transactionState: z.enum(TRANSACTION_STATES),
  doNotSubmitAnotherPayment: z.boolean().optional(),
  message: z.string().optional(),
});
export type PaymentOutcome = z.infer<typeof PaymentOutcomeSchema>;

export interface OutcomeInput {
  reasonCode: string;
  stage: OutcomeStage;
  transactionState: TransactionState;
  requestId?: string;
  txHash?: string;
  message?: string;
  /** Only honoured for VelocityCapExceeded (a meaningful, derived estimate). */
  estimatedRetryAfterSec?: number | null;
}

/** Builds a schema-valid envelope; status and retryable are derived, never chosen ad hoc. */
export function buildOutcome(i: OutcomeInput): PaymentOutcome {
  const unresolved =
    i.transactionState === "signed" ||
    i.transactionState === "broadcast_unknown" ||
    i.transactionState === "pending" ||
    i.transactionState === "confirmed" ||
    i.transactionState === "rpc_verified" ||
    i.transactionState === "cross_verified" ||
    // a reverted receipt can be reorged into a successful inclusion until it is final
    i.transactionState === "reverted" ||
    i.transactionState === "retry_ready";
  const status: OutcomeStatus =
    i.transactionState === "delivered"
      ? "delivered"
      : i.transactionState === "reconciliation_required"
        ? "reconciliation_required"
        : unresolved || PENDING_REASONS.has(i.reasonCode)
          ? "pending"
          : PERMANENT_REASONS.has(i.reasonCode) || RETRYABLE_REASONS.has(i.reasonCode)
            ? "blocked"
            : "failed";
  const mayHaveCharged = unresolved || i.transactionState === "reconciliation_required";
  const retryable = !mayHaveCharged && status !== "delivered" && RETRYABLE_REASONS.has(i.reasonCode);
  const estimate =
    i.reasonCode === "VelocityCapExceeded" && typeof i.estimatedRetryAfterSec === "number"
      ? i.estimatedRetryAfterSec
      : undefined;
  return PaymentOutcomeSchema.parse({
    schema: OUTCOME_SCHEMA_VERSION,
    status,
    reasonCode: i.reasonCode,
    stage: i.stage,
    retryable,
    ...(estimate !== undefined ? { estimatedRetryAfterSec: estimate } : {}),
    ...(i.requestId ? { requestId: i.requestId } : {}),
    ...(i.txHash ? { txHash: i.txHash } : {}),
    transactionState: i.transactionState,
    ...(mayHaveCharged ? { doNotSubmitAnotherPayment: true } : {}),
    ...(i.message ? { message: i.message } : {}),
  });
}
