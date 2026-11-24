import { z } from "zod";

/**
 * Off-chain payment-attempt telemetry. Failed transactions emit no Receipt, so blocked/failed
 * attempts are only ever known from this explicitly labelled, off-chain record.
 */
export const AttemptStageSchema = z.enum([
  "preflight",
  "simulation",
  "signing",
  "broadcast",
  "confirmation",
  "provider",
  "reconciliation",
]);
export const AttemptOutcomeSchema = z.enum(["success", "blocked", "failed", "pending"]);

export const PaymentAttemptSchema = z.object({
  ts: z.number().int(), // unix seconds, wall clock of the recording process
  /** Latest block timestamp the recorder observed for this attempt. Used for ordering against Receipts. */
  chainTs: z.number().int().optional(),
  source: z.enum(["mcp-server", "provider-api"]),
  stage: AttemptStageSchema,
  outcome: AttemptOutcomeSchema,
  runtime: z.string(),
  session: z.string(),
  serviceId: z.string().optional(),
  requestId: z.string().optional(),
  amountRaw: z.string().optional(),
  txHash: z.string().optional(),
  /** Custom error or rule name, e.g. "VelocityCapExceeded" or "token_transfer". */
  reason: z.string().optional(),
  detail: z.string().optional(),
});
export type PaymentAttempt = z.infer<typeof PaymentAttemptSchema>;

export interface TelemetrySink {
  record(a: PaymentAttempt): void;
}

/** Timestamp used to order telemetry against on-chain events (chain time when known). */
export const attemptTime = (a: Pick<PaymentAttempt, "ts" | "chainTs">): number => a.chainTs ?? a.ts;
