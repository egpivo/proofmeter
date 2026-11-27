/**
 * Read-only payment readiness for the Aevum preflight. Mirrors the checks PolicyVault.pay runs before any
 * effect (contracts/src/PolicyVault.sol `_authorize`, checks 1-13), in the same order and with the same error
 * names, so a report can be compared with a simulated pay(). Tier 0 only (the deployment has no attestor).
 * The requestId replay check (12) is not modelled: the preflight always uses a fresh requestId.
 * This is reporting only; the vault remains the sole authority.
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
