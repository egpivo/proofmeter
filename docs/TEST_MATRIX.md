# Test Matrix

Files: `contracts/test/PolicyVault.t.sol` (PV), `PolicyVaultInvariant.t.sol` (INV, handler in `test/handlers/PolicyVaultHandler.sol`), `ServiceRegistry.t.sol` (SR), `DeployPreflight.t.sol` (DP), `DecayDifferential.t.sol` (DD).

Total: **84 tests**.

**Known harness flake (found 2026-11-23, unresolved):** with fresh random seeds, the default profile failed **5 of 10** runs of `PolicyVaultInvariantTest`; the CI profile passed **5 of 5**. Every failure across 12 classified runs is the non-vacuity guard in `afterInvariant` (`no successful payments in run: 0 <= 0`). Foundry attributes it to whichever invariant is running, so it shows up e.g. as `invariant_sessionSpentNeverExceedsSessionCap`. **No safety invariant has failed.**

The shrunk counterexample: the handler's `setOwnerCap` leaves 4 tUSD8 of headroom, `updatePrice` raises prices to 7–9.76 tUSD8, and all three honest payments are correctly rejected with `OwnerCapExceeded`. The guard's assumption ("≥ 3 honest attempts ⇒ ≥ 1 success") is too strong. The vault is behaving correctly. Earlier "all passing" reports for the default profile reflected lucky seeds. Fixing the guard or handler bounds is a test-harness change and is tracked as a blocker in issue #3.

## Mandatory

| # | Requirement | Test | Status (2026-11-22) |
|---|---|---|---|
| 1 | Total spending ≤ ownerCap | INV `invariant_ownerSpentNeverExceedsOwnerCap` (also ownerSpent == Σ successful payments) | PASS (see invariant configuration below) |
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

## Phase 1.1 hardening

| Requirement | Test(s) |
|---|---|
| Deposit is exact-delta (fee-on-transfer token reverts atomically) | PV `test_RevertWhen_DepositWithFeeOnTransferToken` |
| Withdraw is exact-delta (fee-on-transfer token reverts atomically) | PV `test_RevertWhen_WithdrawWithFeeOnTransferToken` |
| Standard token deposit/withdraw deltas | PV `testFuzz_DepositWithdrawExactDeltas` |
| Withdraw with token returning false | PV `test_RevertWhen_DepositOrWithdrawTokenReturnsFalse` |
| Pay with fee-on-transfer token still reverts (`pay()` check kept as-is) | PV `test_RevertWhen_FeeOnTransferToken` |
| Valid attestation within max TTL (inclusive both ends) | PV `test_ValidAttestationWithinMaxTtl` |
| Attestation exceeding max TTL / future `issuedAt` / `validUntil < issuedAt` | PV `test_AttestationExceedingMaxTtlFallsBack`, `testFuzz_TtlAboveMaxNeverRaisesTier` |
| Attestation from previous attestor epoch | PV `test_AttestationFromPreviousEpochFallsBack` |
| Attestor rotation A → B → A | PV `test_AttestorRotationAtoBtoA` |
| Reusing old signature after rotation | PV `test_ReusingOldSignatureAfterRotationCannotPay` |
| Epoch binding independent of generation binding | PV `test_EpochAndGenerationBindingsAreIndependent` |
| Deploy: chain ID exactly 44005 | DP `test_RevertWhen_WrongChain`, `testFuzz_RevertWhen_AnyOtherChain` |
| Deploy: token code / decimals | DP `test_RevertWhen_TokenHasNoCode`, `test_RevertWhen_TokenDecimalsWrong`, `test_RevertWhen_TokenDecimalsUnreadable` |
| Deploy: existing registry must have code | DP `test_RevertWhen_RegistryHasNoCode`, `test_PassesWithExistingRegistry` |
| Deploy: env cannot override chain/token | DP `test_EnvCannotOverrideChainOrToken`, `test_ConstantsAreFixed` |
| Decay vs independent high-precision reference (tolerance 1e-17 rel + 1 UD60x18 unit; measured max ≈ 1.0002e-18; never below reference) | DD `test_DecayMatchesHighPrecisionReference` (90 vectors), `test_DecayExactlyHalvesAtOneHalfLife`, `test_DecayFullyDrainsAtExp2Bound` |

## Invariant configuration

From `contracts/foundry.toml`. `runs` = independent campaigns (fresh `setUp` state each); `depth` = handler calls per campaign.

| Profile | runs | depth | Handler calls per invariant | Invariants |
|---|---|---|---|---|
| default | 256 | 64 | 16,384 | 5 |
| ci | 512 | 128 | 65,536 | 5 |

The five invariants (in `PolicyVaultInvariant.t.sol`) are `invariant_ownerSpentNeverExceedsOwnerCap`, `invariant_sessionSpentNeverExceedsSessionCap`, `invariant_tokenConservation`, `invariant_noDuplicateOrUnauthorizedPayment` and `invariant_accumulatorWithinHighestReachableCap`. Foundry reports each one separately, e.g. `(runs: 512, calls: 65536, reverts: 0)`.

## Invariant harness notes
- Handler actions: `payHonest`, `payAdversarial` (wrong price/version, replayed ids, forged/expired/foreign/stale-generation/wrong-signer attestations), `revoke`, `recreate`, `setOwnerCap`, `setMaxTier`, `deposit`, `withdraw`, `updatePrice`, `warp`.
- Ghost state is derived only from successful calls and token balances.
- `fail_on_revert = true`: vault calls are wrapped in try/catch, so any revert is a handler bug.
- `afterInvariant` asserts honest runtimes actually got payments through (guards against a vacuous campaign — an earlier handler version was vacuous and this check caught it).
