/**
 * Read-only payment READINESS REPORT for the Aevum preflight. This is a reporting approximation of the
 * pre-effect checks in PolicyVault.pay (`_authorize`), valid under the documented M1 assumptions: tier 0 only
 * (no attestor), a standard 6-decimal ERC-20, and the price and version taken from the registry read. It is
 * NOT a complete implementation of checks 1-13, and the vault remains the sole authority. The preflight
 * always compares it with a simulated pay() at the same block (`readiness_matches_simulation`).
 *
 * Modelled here, in contract order and with the contract's error names: InvalidSession, SessionRevoked,
 * SessionExpired, ServiceUnavailable, ServiceNotAllowed, PerTxCapExceeded, SessionCapExceeded,
 * OwnerCapExceeded, VelocityNotConfigured, VelocityCapExceeded (tier-0 cap), InsufficientVaultBalance.
 *
 * Not modelled, and handled elsewhere:
 * - PriceMismatch / ServiceVersionMismatch: the inputs come from the registry read, so they agree by construction.
 *   The preflight's `service_terms` check pins price 10,000 and version 1.
 * - InvalidPayee (payee == vault): the preflight's `service_terms` check pins the payee address.
 * - Attestation and tier resolution (tiers > 0, signatures, watermarks): out of scope. The `tier0_only` check
 *   requires attestor = 0x0.
 * - DuplicateRequestId (check 12): the simulation uses a fresh requestId; replay is covered by the H3/H4 journal.
 * - The exact-delta token transfer (step 14) and token behaviour: only the simulated pay() exercises them.
 * - Velocity decay arithmetic: `currentAccumulator()` is read already decayed at the snapshot block, and the
 *   simulation runs at that same block, so no decay is recomputed here.
 */
export interface ReadinessInput {
  /** Block timestamp the state was read at. */
  now: number;
  /** Price of the service the payment would buy (raw token units). */
  amount: bigint;
  session: {
    generation: bigint;
    revoked: boolean;
    expiry: number;
    perTxCap: bigint;
    sessionCap: bigint;
    spent: bigint;
  };
  serviceAllowed: boolean;
  serviceActive: boolean;
  ownerCap: bigint;
  ownerSpent: bigint;
  /** `currentAccumulator()` is already decayed to the block it was read at (UD60x18). */
  velocity: { halfLifeSec: number; baseVelocityCap: bigint; currentAccumulatorUD60x18: bigint };
  vaultBalance: bigint;
}

export interface Readiness {
  canPayNow: boolean;
  /** Every failing check, in contract order; the first is the error a simulated pay() would revert with. */
  blockers: string[];
}

const WAD = 10n ** 18n;

export function paymentReadiness(i: ReadinessInput): Readiness {
  const s = i.session;
  const b: string[] = [];
  // 1-3 session state (the contract stops at the first; later checks are meaningless without a session)
  if (s.generation === 0n) b.push("InvalidSession");
  else if (s.revoked) b.push("SessionRevoked");
  else if (i.now >= s.expiry) b.push("SessionExpired");
  // 4-7 service availability and allowlist (price/version are pinned to the registry read)
  if (!i.serviceActive) b.push("ServiceUnavailable");
  if (!i.serviceAllowed) b.push("ServiceNotAllowed");
  // 8-10 spending limits
  if (i.amount > s.perTxCap) b.push("PerTxCapExceeded");
  if (s.spent + i.amount > s.sessionCap) b.push("SessionCapExceeded");
  if (i.ownerSpent + i.amount > i.ownerCap) b.push("OwnerCapExceeded");
  // 11 Owner-wide velocity (tier 0)
  const v = i.velocity;
  if (v.halfLifeSec === 0) b.push("VelocityNotConfigured");
  else if (
    i.amount > v.baseVelocityCap ||
    v.currentAccumulatorUD60x18 + i.amount * WAD > v.baseVelocityCap * WAD
  )
    b.push("VelocityCapExceeded");
  // 13 solvency
  if (i.vaultBalance < i.amount) b.push("InsufficientVaultBalance");
  return { canPayNow: b.length === 0, blockers: b };
}
