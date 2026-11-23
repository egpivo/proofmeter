# EIP-712 RiskAttestation — Owner Review (2026-11-23)

Status: **AWAITING OWNER SIGN-OFF.** The schema is frozen for deployment; this memo does not change it.

## Schema

```
RiskAttestation(address session,uint8 tier,uint48 issuedAt,uint48 validUntil,bytes32 dataWatermark,uint64 sessionNonce,uint64 attestorEpoch)
```

Domain: `name = "ProofMeter PolicyVault"`, `version = "1"`, `chainId = 44005`, `verifyingContract = <deployed PolicyVault>`.

## Consistency evidence (commit `65f0b79`)

| Check | Result |
|---|---|
| Type string: `PolicyVault.sol` L27, `docs/CONTRACT_INTERFACES.md`, `docs/SECURITY_REVIEW.md` | identical |
| Field order: `IPolicyVault.RiskAttestation`, `hashAttestation` encode order, test mock struct, `Base._att`, handler | identical (7 fields, same order) |
| Domain constructor | `EIP712("ProofMeter PolicyVault", "1")` |
| Independent digest (cast, outside Solidity) on a local Aevum fork vault (chainId 44005) | `domainSeparator`, `RISK_ATTESTATION_TYPEHASH` and `hashAttestation(...)` all equal the manual computation (`0x5493e9…7848`, `0x21af8a…e668`, `0xcd3649…00fe`) |

## Validation rules (`_resolveTier`): every failure falls back to tier 0, never a revert

| Rule | Code | Tests |
|---|---|---|
| attestor set, signature present | `att == 0 \|\| sig.length == 0 → 0` | `test_TierConfigurationBoundaries` |
| Session binding | `a.session == msg.sender` | `test_AttestationForWrongSessionFallsBack` |
| Generation binding | `a.sessionNonce == current generation` | `test_AttestationFromPreviousGenerationFallsBack` |
| Epoch binding | `a.attestorEpoch == attestorEpoch` | `test_AttestationFromPreviousEpochFallsBack`, `test_AttestorRotationAtoBtoA` |
| Time window | `issuedAt ≤ now ≤ validUntil` (both inclusive) | `test_ValidAttestationWithinMaxTtl` |
| Max lifetime | `validUntil − issuedAt ≤ 1 hour` | `test_AttestationExceedingMaxTtlFallsBack`, `testFuzz_TtlAboveMaxNeverRaisesTier` |
| Tier bound | `1 ≤ tier ≤ maxTier` (Owner-set) | `test_AttestorCannotBypassOwnerHardLimit` |
| Signature | `ECDSA.tryRecover` with no error, recovered signer == attestor | `test_InvalidOrExpiredAttestationFallsBackToTierZero`, two fuzz tests |
| Attestor has no fund or policy power | attestor is not referenced by any Owner, fund or counter function | `test_AttestorCannotBypassOwnerHardLimit` (d) |
| ownerCap, perTx and session caps still apply at any tier | checks 8–10 run before the tier is resolved | `test_AttestorCannotBypassOwnerHardLimit` (b, c) |

## Answers

1. **Why `issuedAt`?** With only `validUntil`, a "1 hour max" rule could only be checked as `validUntil ≤ now + 1h`. A signature with `validUntil` a week ahead would then become valid during its last hour, so the attestor could pre-sign certificates long in advance. A signed `issuedAt` fixes the start of the window (future values are rejected), so the real lifetime is at most 1 h.
2. **Why `attestorEpoch`?** Changing the attestor address alone doesn't revoke what the old key already signed if the Owner later switches back (A → B → A). The epoch is part of the signed payload and goes up on **every** `setAttestor` call, so each call revokes all outstanding certificates.
3. **Attestor rotation:** after `setAttestor(X)`, every attestation signed for an earlier epoch falls back to tier 0, including ones from X itself. That covers re-setting the same key, `setAttestor(0)` followed by re-enabling, and A → B → A. Payments keep working at tier 0.
4. **Expiry:** once `now > validUntil`, the payment simply uses tier 0 and still succeeds if tier-0 limits allow. The Receipt records `appliedTier = 0` and `dataWatermark = 0x0`.
5. **Replay:**
   - **Across sessions:** no (`session` must equal `msg.sender`).
   - **Across generations:** no (`sessionNonce` must equal the current generation).
   - **Across different chain IDs:** no. `chainId` is in the domain.
   - **Across different vault addresses:** no. `verifyingContract` is in the domain.
   - **Across a fork that keeps both the chain ID and the vault address:** **not separated by the domain alone.** A local anvil fork of Aevum reports chain ID 44005, and if the same deployer deploys at the same nonce, the vault gets the **same address**. This happened during the Phase 1.3 rehearsal: the fork vault was `0xDD74…79E0`, exactly the address `forge script` predicted for that sender on live Aevum. A signature made for that fork vault is byte-for-byte valid for a live vault at that address (if the session, generation, epoch and time window also match). The other bindings narrow this, since the epoch, generation and session must all match live state, but they are not a substitute.
   - **Operational rule:** the production attestor key must **never** sign on local forks, devnets, CI or any test environment. Use a separate throwaway attestor key in every non-production environment. A production-key signature made on a fork must be treated as live, and the response is `setAttestor` (which bumps the epoch and revokes it).
   - **Across epochs:** no.
   - **Within its own ≤ 1 h window, same session:** yes, by design. It's a short-lived session-level risk certificate, not a payment authorization, and every payment still needs a fresh `requestId` and must pass every cap.

## Owner sign-off checklist

- [ ] Type string and field order above are final for the Aevum deployment
- [ ] Domain name `ProofMeter PolicyVault`, version `1` accepted
- [ ] 1-hour maximum attestation lifetime accepted
- [ ] Reuse within the ≤ 1 h window (same session) accepted as intended behaviour
- [ ] `setAttestor` revoking all outstanding attestations (epoch bump) accepted
- [ ] Tier-0 fallback on any invalid attestation, never a revert, accepted
- [ ] The future Risk Attestor service will sign exactly this payload (no schema change after deployment; changing it would require a new vault)
