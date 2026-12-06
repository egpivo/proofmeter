import { type Hex, isAddress, isHex, toHex } from "viem";
import { z } from "zod";
import { ApprovalRefSchema } from "./approval.js";

const address = z.string().refine((v) => isAddress(v, { strict: false }), "invalid address");
const bytes32 = z.string().refine((v) => isHex(v) && v.length === 66, "invalid bytes32");
const rawAmount = z.string().regex(/^[0-9]+$/, "raw amount must be a decimal integer string");

export const PAY_FUNCTION =
  "pay(bytes32,bytes32,uint256,uint32,(address,uint8,uint48,uint48,bytes32,uint64,uint64),bytes)" as const;

/** Tier 0: zero-valued RiskAttestation and empty signature (exactly as in the Aevum smoke test). */
export const ZERO_ATTESTATION = {
  session: "0x0000000000000000000000000000000000000000",
  tier: 0,
  issuedAt: 0,
  validUntil: 0,
  dataWatermark: "0x0000000000000000000000000000000000000000000000000000000000000000",
  sessionNonce: 0n,
  attestorEpoch: 0n,
} as const;

export const PAYMENT_HEADERS = {
  requestId: "x-proofmeter-request-id",
  txHash: "x-proofmeter-tx",
  /** Multi-tenant quote binding: the agent's OWN configured vault and session (never model input). */
  vault: "x-proofmeter-vault",
  session: "x-proofmeter-session",
} as const;

/** Body of an HTTP 402 response. "x402-style": not an official x402 facilitator integration. */
export const PaymentRequirementSchema = z.object({
  scheme: z.literal("proofmeter-policyvault-v1"),
  description: z.string(),
  resource: z.string(),
  chainId: z.number().int().positive(),
  token: z.object({ address, decimals: z.number().int().min(0).max(36), symbol: z.string() }),
  vault: address,
  serviceId: bytes32,
  serviceVersion: z.number().int().positive(),
  amountRaw: rawAmount,
  payee: address,
  requestId: bytes32,
  method: z.object({
    contract: address,
    function: z.literal(PAY_FUNCTION),
    args: z.object({
      serviceId: bytes32,
      requestId: bytes32,
      expectedPrice: rawAmount,
      expectedServiceVersion: z.number().int().positive(),
      attestation: z.literal("zero (tier 0)"),
      signature: z.literal("0x"),
    }),
  }),
  retry: z.object({ headers: z.object({ requestId: z.string(), txHash: z.string() }) }),
  issuedAt: z.string(),
});
export type PaymentRequirement = z.infer<typeof PaymentRequirementSchema>;

export const PaymentRequiredBodySchema = z.object({
  error: z.literal("payment_required"),
  flow: z.literal("x402-style"),
  requirement: PaymentRequirementSchema,
  /** P1: reference to the server-created payment intent awaiting Owner approval (never proof of approval). */
  approval: ApprovalRefSchema.optional(),
});

/** Unique random bytes32 request id (works in Node and browsers). */
export function newRequestId(): Hex {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
}
