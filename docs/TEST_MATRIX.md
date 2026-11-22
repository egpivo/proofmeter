# Test Matrix

Files: `contracts/test/PolicyVault.t.sol` (PV), `PolicyVaultInvariant.t.sol` (INV, handler in `test/handlers/PolicyVaultHandler.sol`), `ServiceRegistry.t.sol` (SR).

## Mandatory

| # | Requirement | Test | Status (2026-11-22) |
|---|---|---|---|
| 1 | Total spending ≤ ownerCap | INV `invariant_ownerSpentNeverExceedsOwnerCap` (also ownerSpent == Σ successful payments) | PASS 256×64 / CI 512×128 |
| 2 | Every session ≤ sessionCap | INV `invariant_sessionSpentNeverExceedsSessionCap` (also spent == Σ that generation's payments) | PASS |
| 3 | Expired/revoked cannot pay | PV `test_RevertWhen_SessionExpiredOrRevoked`; INV `invariant_noDuplicateOrUnauthorizedPayment` | PASS |
| 4 | Duplicate requestId rejected | PV `test_RevertWhen_RequestIdReused` (same session, other session, after recreation); INV | PASS |
| 5 | Vault debit == payee credit | PV `test_PaymentPreservesTokenValue`, `testFuzz_PaymentPreservesTokenValue`; INV `invariant_tokenConservation` | PASS |
| 6 | Accumulator decays; burst reverts | PV `test_VelocityDecaysAndBurstReverts`, `testFuzz_AccumulatorNeverIncreasesWithoutPayment` | PASS |
| 7 | Forged/expired attestation ⇒ tier 0 | PV `test_InvalidOrExpiredAttestationFallsBackToTierZero`, `testFuzz_ForgedAttestationNeverRaisesTier`, `testFuzz_RandomSignatureBytesNeverRaiseTier` | PASS |
| 8 | Tier ≤ Owner max; never bypasses ownerCap | PV `test_AttestorCannotBypassOwnerHardLimit`; INV (`tierAboveMaxApplied == 0`) | PASS |
| 9 | Revoking A leaves B operational | PV `test_RevokeSessionDoesNotAffectOtherSessions` | PASS |

## Additional coverage

| Requirement | Test(s) |
|---|---|
| Unauthorized Owner ops | `test_RevertWhen_NonOwnerCallsOwnerFunctions`, `test_OwnerIsDeployerAndImmutable` |
| Service registration ownership | SR `test_RevertWhen_NonProviderUpdatesOrDeactivates`, `testFuzz_OnlyProviderControlsService`, `test_RevertWhen_RegisterDuplicateId` |
| Registry validation / versions | SR `test_Register_*`, `test_RevertWhen_Register*`, `test_Update_IncrementsVersion`, `test_RevertWhen_UpdateWithInvalidValues` |
| Service deactivation | SR `test_Deactivate_IsPermanent`; PV `test_RevertWhen_ServiceUnknownOrDeactivated` |
| Allowlist enforcement | `test_RevertWhen_ServiceNotAllowed` |
| Price mismatch | `test_RevertWhen_PriceMismatch` |
| Version mismatch (payee swap at same price) | `test_RevertWhen_ServiceVersionMismatch` |
| Per-tx / session / owner caps | `test_RevertWhen_PerTxCapExceeded`, `test_RevertWhen_SessionCapExceeded`, `test_RevertWhen_OwnerCapExceeded`, `test_OwnerCapIsLifetimeAndNotResetByDeposit` |
| Insufficient balance | `test_RevertWhen_InsufficientVaultBalance`, `test_DepositWithdraw` |
| Session recreation & nonce isolation | `test_SessionRecreationIsolatesGenerations`, `test_RevokedSessionCanBeRecreated`, `test_RevertWhen_InvalidSessionCreation`, `test_RevertWhen_RevokeInvalid` |
| Wrong signer / wrong session / old generation | `test_RevertWhen_AttestationFromWrongSigner`, `test_AttestationForWrongSessionFallsBack`, `test_AttestationFromPreviousGenerationFallsBack` |
| Tier configuration boundaries | `test_TierConfigurationBoundaries`, `test_AttestationValidUntilIsInclusive`, `test_RevertWhen_InvalidVelocityConfig`, `test_RevertWhen_VelocityNotConfigured`, `test_SetVelocityCheckpointsAccumulator` |
| Token transfer failures | `test_RevertWhen_FeeOnTransferToken`, `test_RevertWhen_TokenReturnsFalse`, `test_RevertWhen_TokenTransferReverts` |
| Reentrancy | `test_ReentrancyIsBlocked` (re-entrant token is itself a valid session; only the guard stops it) |
| Atomicity of failure | `test_FailedPaymentLeavesNoStateChange` |
| Receipt completeness | `test_ReceiptContainsVerificationFields` |
| Shared accumulator across sessions | `testFuzz_SharedAccumulatorAcrossSessions`, mandatory #9 |
| Accumulator bound | INV `invariant_accumulatorWithinHighestReachableCap` |

## Invariant harness notes
- Handler actions: `payHonest`, `payAdversarial` (wrong price/version, replayed ids, forged/expired/foreign/stale-generation/wrong-signer attestations), `revoke`, `recreate`, `setOwnerCap`, `setMaxTier`, `deposit`, `withdraw`, `updatePrice`, `warp`.
- Ghost state is derived only from successful calls and token balances.
- `fail_on_revert = true`: vault calls are wrapped in try/catch, so any revert is a handler bug.
- `afterInvariant` asserts honest runtimes actually got payments through (guards against a vacuous campaign — an earlier handler version was vacuous and this check caught it).
