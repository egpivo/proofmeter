# Security Review — Phase 1.1 Hardening (2026-11-23)

Scope: `contracts/src/PolicyVault.sol`, `contracts/src/ServiceRegistry.sol`, `contracts/script/DeployPreflight.sol`, `contracts/script/Deploy.s.sol`. Self-review only; **this is not an external audit.**

## 1. Changes made

| # | Area | Change | Tests |
|---|---|---|---|
| H-1 | Deployment (P0) | Chain ID 44005 and the tUSD8 address are hard-coded constants in `DeployPreflight`. The preflight also checks that the token has bytecode, that `decimals() == 6`, and that any reused registry has bytecode. Removed the `EXPECTED_CHAIN_ID` / `TUSD8_ADDRESS` env vars | `DeployPreflight.t.sol` (10) + live Aevum simulation (no broadcast) |
| H-2 | Token accounting | `deposit` / `withdraw` check before/after balances of both parties; each delta must equal `amount`, else `TokenTransferMismatch` (shared `_requireExactDelta`). The `pay()` check is unchanged | 4 new PV tests |
| H-3 | Attestation lifetime | New signed field `issuedAt`. Requires `issuedAt ≤ now ≤ validUntil` and `validUntil − issuedAt ≤ MAX_ATTESTATION_TTL` (1 h). Otherwise tier 0 | 3 new PV tests (incl. fuzz) |
| H-4 | Attestor epoch | `attestorEpoch` (uint64) is bumped on **every** `setAttestor` call and is part of the signed payload. A stale epoch falls back to tier 0, which closes the A → B → A replay | 4 new PV tests |

The EIP-712 typehash changed to:
`RiskAttestation(address session,uint8 tier,uint48 issuedAt,uint48 validUntil,bytes32 dataWatermark,uint64 sessionNonce,uint64 attestorEpoch)`.
Session-generation binding is unchanged. An invalid attestation still can only ever fall back to tier 0.

Design note on TTL: with only `validUntil`, "lifetime ≤ 1 h" can only be checked as `validUntil ≤ now + 1h`. A signature dated far in the future would then become usable once enough time had passed. Binding to a signed `issuedAt` bounds the real lifetime. Future-dated `issuedAt` is rejected.

## 2. Static analysis

### Slither — EXECUTED
- Version: `slither 0.11.3` (installed with `uv tool install slither-analyzer==0.11.3`), solc 0.8.24.
- Command (from `contracts/`): `slither . --filter-paths "lib/|test/|script/" --exclude-dependencies`
- Result: `analyzed (20 contracts with 100 detectors), 7 result(s) found`. Triage:

| # | Detector | Location | Severity (Slither) | Verdict | Rationale |
|---|---|---|---|---|---|
| S-1 | incorrect-equality | `_decayedAccumulator`: `dt == 0` | Medium | False positive | Short-cut for "no time elapsed"; `dt` is a timestamp difference, not a manipulable balance. Exact-zero equality is the intended semantics |
| S-2 | unused-return | `_resolveTier`: 3rd return of `ECDSA.tryRecover` ignored | Medium | False positive | Third value is `errArg` (diagnostic). `err` is checked (`!= NoError`) and the recovered address is compared |
| S-3 | missing-zero-check | `setAttestor(attestor_)` | Low | Accepted by design | `address(0)` is the documented way to disable attestations (everything tier 0). Owner-only |
| S-4 | timestamp | `createSession` expiry comparisons | Low | Accepted limitation | Expiry is inherently time-based; validator timestamp drift (seconds) is immaterial for session TTLs |
| S-5 | timestamp | `_authorize`: `block.timestamp >= s.expiry` | Low | Accepted limitation | Same as S-4 |
| S-6 | timestamp | `_resolveTier`: `issuedAt`/`validUntil` | Low | Accepted limitation | A few seconds of drift cannot widen a window beyond 1 h + drift. Failure mode is tier 0 (fail-closed) |
| S-7 | timestamp | `_decayedAccumulator` | Low | Accepted limitation | Decay is time-based by specification. Drift of seconds changes the accumulator by a negligible fraction |

No findings were suppressed. No inline `slither-disable` comments were added.

### Aderyn — EXECUTED (Linux, 2026-11-23)

**Tool status:** Cyfrin has **retired** Aderyn. Its README says: "Aderyn is retired and no longer maintained. There are no supported installation or upgrade paths." Binaries were withdrawn from GitHub releases, and the shell installer only prints a retirement notice. This result therefore comes from an **unmaintained** tool, built from the retained `aderyn-v0.6.8` source tag.

| Item | Value |
|---|---|
| Version | `aderyn 0.6.8` (git tag `aderyn-v0.6.8`, commit `a2884204`) |
| Environment | Docker container `rust:1.92-bookworm`: Debian GNU/Linux 12, kernel `6.5.11-linuxkit`, `aarch64` (Docker Desktop 24.0.7 on the macOS host); repo mounted read-only and copied inside |
| Toolchain | `rustc 1.92.0-nightly (844264add 2025-10-14)`. Nightly is required: v0.6.8 uses `#![feature(result_option_map_or_default)]` (fails on stable with E0554), and its `svm-rs` dependency needs `file_lock` (fails on nightly-2025-06-01 with E0658) |
| Install | `rustup toolchain install nightly-2025-10-15 --profile minimal` then `cargo +nightly-2025-10-15 install --git https://github.com/Cyfrin/aderyn --tag aderyn-v0.6.8 --locked aderyn` |
| Command | `cd contracts && aderyn . --output aderyn-report.md` (and `.json`) |
| Scope | Auto-detected Foundry project; 4 files ingested (`src/PolicyVault.sol`, `src/ServiceRegistry.sol`, `src/interfaces/IPolicyVault.sol`, `src/interfaces/IServiceRegistry.sol`); solc 0.8.24; EVM shanghai |
| Result | exit 0, 88 detectors. **High: 0 · Low: 5 detectors (13 instances)** |

Project Solidity dependencies were not modified. The earlier macOS attempts (npm 404, crates.io, Homebrew, release binaries, stable-toolchain source build) all failed because of the retirement and the nightly requirement above.

| # | Detector | Instances (file:line) | Classification | Justification |
|---|---|---|---|---|
| A-1 | centralization-risk | `PolicyVault.sol` L86 `deposit`, L98 `withdraw`, L112 `setOwnerCap`, L120 `setVelocity`, L130 `setTierVelocityCap`, L137 `setMaxTier`, L145 `setAttestor`, L159 `createSession`, L184 `revokeSession` | Accepted design limitation | The product is an Owner-controlled vault by specification, with one vault per Owner. `owner` is immutable (no transfer or renounce path), and the Owner can only affect their own funds and sessions. Losing the Owner key means losing control of that vault; documented as an operational risk |
| A-2 | costly-loop | L177 (allowlist `SSTORE` loop in `createSession`) | Accepted design limitation | The array is supplied by the Owner, and only the Owner pays the gas. A very large array can only make the Owner's own transaction fail; no other party can be blocked. Not a cross-user DoS |
| A-3 | non-reentrant-not-first | L86 `deposit`, L98 `withdraw` (`onlyOwner nonReentrant`) | False positive | `onlyOwner` only compares `msg.sender` with an immutable and makes no external calls, so running it before the guard cannot open a reentrancy window. `test_ReentrancyIsBlocked` confirms `pay` is guarded; `deposit`/`withdraw` use the same guard |
| A-4 | require-revert-in-loop | L177–178 (`revert InvalidSessionConfig()` on a zero service id) | False positive | The revert inside the loop is intended all-or-nothing input validation for an Owner-only call; a partially written allowlist would be worse. Covered by `test_RevertWhen_InvalidSessionCreation` |
| A-5 | state-no-address-check | L146 `attestor = attestor_` | Accepted design limitation | `address(0)` is the documented way to disable attestations (everything falls back to tier 0). Same as Slither S-3 |

No high or critical findings. Nothing was suppressed or changed in response.

## 3. Numerical validation of decay

- Reference: `contracts/script/decay_reference.py`, which uses mpmath at 80 significant digits. It computes `floor(A · 1e18 · 2^(−dt/halfLife))` and shares no code with PRBMath.
- Vectors: `contracts/test/DecayVectors.sol` (generated), 5 amounts × 18 timings = **90 vectors**.
  - Amounts: 1 raw unit; 1 tUSD8; 123.456789; 7.000003; and `MAX_VELOCITY_CAP` = 1e36.
  - Timings: zero elapsed; 1 s; ¼, ⅓ and ½ half-life; 1, 1.7, 2, 3, 10 and 64 half-lives; just below and at the `exp2` bound (192); 1-year idle; minimum half-life (1 s); maximum half-life (365 days); and an odd half-life ratio.
- Test: `contracts/test/DecayDifferential.t.sol`. It runs through the real external path (one payment sets the accumulator to exactly `A·1e18`, then `vm.warp`, then `currentAccumulator()`).

**Units.** `PolicyVault` stores the accumulator as PRBMath UD60x18 of *raw ERC-20 units*: an accumulator of `X` raw units is stored as `X · 1e18`. tUSD8 has 6 decimals, so 1 tUSD8 = `1e6` raw units = `1e24` UD60x18 units. Absolute errors below are given in both representations. Relative error has no unit.

Measured on 2026-11-23 (`forge test --match-contract DecayDifferentialTest -vv`). Diagnostics use a **1e36 relative-error scale** (1 = 1e-36), rounded down. An earlier 1e18 scale was too coarse; it logged `1` and led to an incorrect "≤ 1e-18" claim. Both maxima below were recomputed independently with mpmath (80 digits) and match.

| Metric | Value |
|---|---|
| Vectors | 90 (exact 61 · above reference 29 · **below reference 0**) |
| Max relative error | **1.000192559 × 10⁻¹⁸** (logged `1000192559420674484` at 1e36 scale), at vector 1: A = 1 raw unit, halfLife = 1 h, dt = 1 s. Reference = 999,807,477,651,317,445 UD60x18 units; on-chain is exactly **1 UD60x18 unit** higher, so this is floor quantization at the smallest representable step (1e-18 raw unit), not an approximation error in `exp2` |
| Max absolute error | **9.76879598 × 10³⁵ UD60x18 units = 9.76879598 × 10¹⁷ raw token units** (≈ 9.77 × 10¹¹ tUSD8), at vector 73: A = 1e36 raw units (`MAX_VELOCITY_CAP`), dt = 1 s. Relative error there is **9.770677 × 10⁻¹⁹** |
| Zero elapsed | exact |
| One / two half-lives | exact (`exp2` of an integer is exact) |
| ≥ 192 half-lives | exactly 0 (the reference also floors to 0) |

Correction to the Phase 1.1 report: it stated the absolute error was "< 1 raw token unit". That was wrong. 9.77e35 UD60x18 units is 9.77e17 raw units. It is small *relative to* the 1e36-unit accumulator (≈ 1e-18), but not small in absolute terms. In practice, accumulators are bounded by real token balances; tUSD8's total supply on Aevum is ~3.2e12 raw units. At that scale a 1e-18 relative error is far below one raw unit.

**Tolerance asserted (unchanged):** `|onchain − ref| ≤ ref · 1e-17 + 1` UD60x18 unit, and `onchain + 1 ≥ ref`. The tolerance is what the test *guarantees*. The measured maximum (≈ 1.0002e-18) is ~10× tighter, but it is an observation over these 90 vectors, not a proven bound for all inputs.

**Rounding behavior:** across all 90 vectors the on-chain accumulator is never below the exact floor reference. Dividing by PRBMath's `exp2` result (itself rounded down) yields a quotient at or slightly above the true value, so the vault doesn't under-report recent spending, which is the conservative direction for a velocity cap. This one-sidedness is measured, not proven. The test enforces it with 1 unit of slack.

**Remaining uncertainty:** the vectors sample 5 amounts × 18 timings. Input combinations outside these samples are covered only by the asserted tolerance.

## 4. Invariant harness flake — fixed (Phase 1.2)

The Phase 1.1 non-vacuity guard ("≥ 3 honest attempts ⇒ ≥ 1 success") produced false failures: `--fuzz-seed 9` reproduced it deterministically through `setOwnerCap(headroom 0)` followed by legitimate `OwnerCapExceeded` rejections. **No safety invariant ever failed; it was a harness defect, not a contract defect.**

The honest fuzz payer now only attempts services within the exact affordability limit (OwnerCap, perTx and session headroom, velocity headroom at the effective tier, vault balance). Otherwise it records a skip. `afterInvariant` requires `successfulFuzzPays > 0` whenever an affordable attempt occurred, and `unexpectedHonestReverts == 0`. A setUp seed payment exists as a baseline but never counts as a fuzzed success.

Stress results: 40/40 default-profile seeds and 10/10 CI-profile seeds pass. That includes seed 9 and three random seeds that fail the old harness. Details are in `TEST_MATRIX.md`. No production contract, interface, script or Foundry setting was changed.

## 5. Remaining known limitations (unchanged)
- tUSD8 on Aevum is an upgradeable proxy. Non-standard behaviour makes transfers revert rather than mis-account.
- A Receipt proves payment and authorization, not data correctness.
- Failed transactions emit no events.
- `requestId == 0` is accepted once.
- No external audit.
