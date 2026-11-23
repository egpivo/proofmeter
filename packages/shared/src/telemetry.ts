import { z } from "zod";

/**
 * Off-chain payment-attempt telemetry. Failed transactions emit no Receipt, so blocked/failed
 * attempts are only ever known from this explicitly labelled, off-chain record.
 */
export const AttemptStageSchema = z.enum(["preflight", "simulation", "broadcast", "provider"]);
export const AttemptOutcomeSchema = z.enum(["success", "blocked", "failed", "pending"]);

export const PaymentAttemptSchema = z.object({
  ts: z.number().int(), // unix seconds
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
