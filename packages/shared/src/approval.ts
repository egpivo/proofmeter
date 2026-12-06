import { type Address, encodeAbiParameters, getAddress, type Hex, keccak256 } from "viem";
import { z } from "zod";

/**
 * P1 payment intents and Owner approval. An intent is created SERVER-SIDE by the Provider from its own quote
 * (the agent supplies no field). The Owner approves the exact intent in the Dashboard; the approval is
 * consumed once, before signing. Nothing returned to an agent (intentId, intentHash) is proof of approval:
 * only the server's stored state is.
 */
export const INTENT_DOMAIN = "proofmeter.intent.v1";
/** How long an intent may wait for the Owner's decision. */
export const INTENT_TTL_SEC = 15 * 60;

export type IntentStatus = "awaiting_approval" | "approved" | "rejected" | "expired" | "consumed";
export const INTENT_STATUSES: readonly IntentStatus[] = [
  "awaiting_approval",
  "approved",
  "rejected",
  "expired",
  "consumed",
];

/** The Provider's quote fields that an approval is bound to. */
export interface QuoteBinding {
  chainId: number;
  token: Address;
  vault: Address;
  serviceId: Hex;
  serviceVersion: number;
  amountRaw: string;
  payee: Address;
  requestId: Hex;
  resource: string;
  issuedAt: string;
}

/** Every payment-critical field of an intent. Changing any of them changes `intentHash`. */
export interface IntentFields extends QuoteBinding {
  session: Address;
  quoteHash: Hex;
  expiresAt: number;
}

const amount = (s: string) => {
  if (!/^[0-9]{1,78}$/.test(s)) throw new Error("amountRaw must be a decimal integer");
  return BigInt(s);
};

export function quoteHash(q: QuoteBinding): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "string" },
        { type: "string" },
      ],
      [
        `${INTENT_DOMAIN}/quote`,
        BigInt(q.chainId),
        getAddress(q.token),
        getAddress(q.vault),
        q.serviceId,
        BigInt(q.serviceVersion),
        amount(q.amountRaw),
        getAddress(q.payee),
        q.requestId,
        q.resource,
        q.issuedAt,
      ],
    ),
  );
}

export function intentHash(f: IntentFields): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "uint256" },
      ],
      [
        INTENT_DOMAIN,
        BigInt(f.chainId),
        getAddress(f.vault),
        getAddress(f.session),
        f.requestId,
        getAddress(f.token),
        amount(f.amountRaw),
        getAddress(f.payee),
        f.serviceId,
        BigInt(f.serviceVersion),
        f.quoteHash,
        BigInt(f.expiresAt),
      ],
    ),
  );
}

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/** Public view of an intent (Provider agent surface and Owner Dashboard). */
export const IntentViewSchema = z.object({
  intentId: z.string().min(1).max(64),
  status: z.enum(["awaiting_approval", "approved", "rejected", "expired", "consumed"]),
  intentHash: hex32,
  quoteHash: hex32,
  chainId: z.number().int().positive(),
  vault: addr,
  session: addr,
  requestId: hex32,
  token: addr,
  amountRaw: z.string().regex(/^[0-9]+$/),
  payee: addr,
  serviceId: hex32,
  serviceVersion: z.number().int().positive(),
  resource: z.string(),
  issuedAt: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  decidedAt: z.number().int().nullable(),
  consumedAt: z.number().int().nullable(),
});
export type IntentView = z.infer<typeof IntentViewSchema>;

/** Reference attached to a 402 quote. A reference only: never proof that anyone approved anything. */
export const ApprovalRefSchema = z.object({
  intentId: z.string().min(1).max(64),
  intentHash: hex32,
  expiresAt: z.number().int(),
  status: z.literal("awaiting_approval"),
});
export type ApprovalRef = z.infer<typeof ApprovalRefSchema>;

/** Recomputes both hashes of a view; true only if the stored hashes match its own fields. */
export function intentViewIsConsistent(v: IntentView): boolean {
  try {
    const qh = quoteHash(v as unknown as QuoteBinding);
    if (qh.toLowerCase() !== v.quoteHash.toLowerCase()) return false;
    const ih = intentHash({
      ...(v as unknown as QuoteBinding),
      session: v.session as Address,
      quoteHash: qh,
      expiresAt: v.expiresAt,
    });
    return ih.toLowerCase() === v.intentHash.toLowerCase();
  } catch {
    return false;
  }
}
