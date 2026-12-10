# Test Matrix

Files: `contracts/test/PolicyVault.t.sol` (PV), `PolicyVaultInvariant.t.sol` (INV, fixture in `PolicyVaultInvariantFixture.sol`, handler in `test/handlers/PolicyVaultHandler.sol`), `PolicyVaultHarness.t.sol` (HAR), `ServiceRegistry.t.sol` (SR), `DeployPreflight.t.sol` (DP), `DecayDifferential.t.sol` (DD).

Total at deployment (historical snapshot, 2026-11-23): **95 tests** (6 suites), all passing locally in both profiles. GitHub Actions now runs the `ci` profile on every push and pull request (`.github/workflows/contracts.yml`). Invariant stability was stress-tested across 50 seeded campaigns (see "Invariant harness flake — fixed" below).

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

## Phase 1.2: invariant harness self-tests (HAR)

| Requirement | Test |
|---|---|
| Affordable honest payment succeeds (real `pay()`) | `test_AffordableHonestPaymentSucceeds` |
| Fuzzed success updates real balances and ghost accounting | `test_FuzzedSuccessUpdatesBalancesAndGhostAccounting` |
| No affordable service ⇒ skip, not false failure | `test_NoAffordableServiceSkipsInsteadOfFailing` |
| OwnerCap exhaustion ⇒ legitimate skipping (the seed-9 counterexample) | `test_OwnerCapExhaustionCausesLegitimateSkipping` |
| Velocity exhaustion ⇒ legitimate skipping; vault itself rejects; decay restores | `test_VelocityExhaustionCausesLegitimateSkipping` |
| Hostile-but-legal campaign with no fuzzed successes does not falsely fail | `test_CampaignWithNoFurtherSuccessesDoesNotFalselyFail` |
| setUp seed excluded from fuzz-success counters and from the fuzzer | `test_SetupSeedIsExcludedFromFuzzCounters`, `test_SeedSelectorIsExcludedFromFuzzing`, `test_RevertWhen_SeedCalledTwice` |
| Guard still bites: an affordable honest revert is flagged | `test_AffordableHonestRevertIsFlagged` |
| Safety checks still detect accounting drift | `test_SafetyChecksStillDetectAccountingDrift` |

## Invariant configuration

From `contracts/foundry.toml`. `runs` = independent campaigns (fresh `setUp` state each); `depth` = handler calls per campaign.

| Profile | runs | depth | Handler calls per invariant | Invariants |
|---|---|---|---|---|
| default | 256 | 64 | 16,384 | 5 |
| ci | 512 | 128 | 65,536 | 5 |

The five invariants (in `PolicyVaultInvariant.t.sol`) are `invariant_ownerSpentNeverExceedsOwnerCap`, `invariant_sessionSpentNeverExceedsSessionCap`, `invariant_tokenConservation`, `invariant_noDuplicateOrUnauthorizedPayment` and `invariant_accumulatorWithinHighestReachableCap`. Foundry reports each one separately, e.g. `(runs: 512, calls: 65536, reverts: 0)`.

## Invariant harness flake — fixed (Phase 1.2, 2026-11-23)

**Original failure.** `afterInvariant` asserted "≥ 3 honest attempts ⇒ ≥ 1 successful payment". With `forge test --mc PolicyVaultInvariantTest --fuzz-seed 9` (default profile) it failed deterministically. The shrunk sequence: `setOwnerCap(headroom 0)` followed by three `payHonest` calls; the replay showed 15 reverts, all `OwnerCapExceeded()`. All five invariants reported the same guard message (`no successful payments in run`), and no safety assertion failed. The vault was right to reject those payments, so this was a **harness false positive**: legitimate policy limits can reject every attempt.

**Fix (test-harness only; no production contract changed):**
1. `payHonest` computes the exact affordability limit:
   `min(ownerCap − ownerSpent, perTxCap, sessionCap − spent, floor((velocityCap(tier)·1e18 − acc)/1e18), vault balance)`.
   It uses the tier the vault would actually apply (`effectiveTier`). Only services that are active, allowed for the session's current generation and priced within the limit are eligible.
2. If no service is eligible, the attempt is skipped and `ghostHonestSkipped++`. Otherwise `ghostHonestAffordable++`, a random eligible service is picked, and a real `PolicyVault.pay()` runs with a fresh request id. `successfulFuzzPays++` happens only when the payment actually succeeded. All ghost accounting goes through the same `_execute` path as before.
3. `afterInvariant`:
   - if `ghostHonestAffordable > 0`, then `successfulFuzzPays > 0`;
   - `unexpectedHonestReverts == 0`, i.e. any revert of an affordable honest payment fails the run;
   - the seed request id is consumed on-chain.
4. Optional baseline: `setUp` runs one real seed payment (cheapest service, tier 0, no attestation) through `seedHonestPayment()`. That selector is excluded from fuzzing, and the seed **never** counts toward `successfulFuzzPays` or `ghostHonestAffordable`.

Unchanged: all adversarial actions (`payAdversarial`, `setOwnerCap` including headroom 0, `updatePrice`, `revoke`, `recreate`, `setMaxTier`, `deposit`, `withdraw`, `warp`), the five safety invariants, `fail_on_revert = true`, runs and depth.

**Stress validation** (each run with a fresh `FOUNDRY_INVARIANT_FAILURE_PERSIST_DIR`, so no cached counterexample is replayed):

| Profile | Seeds (`--fuzz-seed`) | Result |
|---|---|---|
| default (256 × 64) | 1–20 | 20/20 exit 0, 5/5 invariants each, 0 reverts |
| default (256 × 64) | 801355761, 852624533, 52940362, 909476163, 767818819, 262650496, 486809136, 845002354, 1053144766, 227247992, 771742919, 371295920, 480179570, 233321037, 149318258, 987091838, 297706029, 961071177, 633509411, 885720220 | 20/20 exit 0, 5/5 invariants each, 0 reverts |
| ci (512 × 128) | 1–10 | 10/10 exit 0, 5/5 invariants each, 0 reverts |

A/B check on the same random seeds against the old harness (commit `44c85d1`, separate git worktree): the old harness failed on **3/20** (480179570, 233321037, 297706029) and on seed 9; the fixed harness passes all of them.

## Invariant harness notes
- Handler actions: `payHonest`, `payAdversarial` (wrong price/version, replayed ids, forged/expired/foreign/stale-generation/wrong-signer attestations), `revoke`, `recreate`, `setOwnerCap`, `setMaxTier`, `deposit`, `withdraw`, `updatePrice`, `warp`.
- Ghost state is derived only from successful calls and token balances.
- `fail_on_revert = true`: vault calls are wrapped in try/catch, so any revert is a handler bug.
- `afterInvariant` enforces fuzzed non-vacuity (`ghostHonestAffordable > 0 ⇒ successfulFuzzPays > 0`) and `unexpectedHonestReverts == 0`. See "Invariant harness flake — fixed".
