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

### Aderyn — NOT EXECUTED
Aderyn could not be installed on this machine (macOS arm64, rustc 1.92.0):
1. `npm install -g @cyfrin/aderyn` → `npm error 404`
2. `cargo install aderyn --locked` → `could not find aderyn in registry crates-io`
3. `brew install cyfrin/tap/aderyn` → failed (no binary installed)
4. GitHub releases `aderyn-v0.6.3` … `v0.6.8` → no `aarch64-apple-darwin` binary attached (checksums only)
5. `cargo install --git https://github.com/Cyfrin/aderyn --tag aderyn-v0.6.8 [--locked]` → `could not compile aderyn_driver`

**No Aderyn results exist; none are claimed.** Follow-up: run Aderyn in a Linux container or CI job (tracked in issue #3).

## 3. Numerical validation of decay

- Reference: `contracts/script/decay_reference.py`, which uses mpmath at 80 significant digits. It computes `floor(A · 1e18 · 2^(−dt/halfLife))` and shares no code with PRBMath.
- Vectors: `contracts/test/DecayVectors.sol` (generated), 5 amounts × 18 timings = **90 vectors**.
  - Amounts: 1 raw unit; 1 tUSD8; 123.456789; 7.000003; and `MAX_VELOCITY_CAP` = 1e36.
  - Timings: zero elapsed; 1 s; ¼, ⅓ and ½ half-life; 1, 1.7, 2, 3, 10 and 64 half-lives; just below and at the `exp2` bound (192); 1-year idle; minimum half-life (1 s); maximum half-life (365 days); and an odd half-life ratio.
- Test: `contracts/test/DecayDifferential.t.sol`. It runs through the real external path (one payment sets the accumulator to exactly `A·1e18`, then `vm.warp`, then `currentAccumulator()`).

Measured on 2026-11-23 (`forge test --mc DecayDifferential -vv`):

| Metric | Value |
|---|---|
| Max relative error | ≤ 1e-18 (logged `1` at 1e18 scale) |
| Max absolute error | 9.77e35 UD60x18 units, at A = 1e36 (i.e. ≈ 1e-18 relative; < 1 raw token unit) |
| On-chain above reference | 29 / 90 |
| On-chain below reference | **0 / 90** |
| Zero elapsed | exact |
| One / two half-lives | exact (`exp2` of an integer is exact) |
| ≥ 192 half-lives | exactly 0 (reference also floors to 0) |

**Tolerance asserted:** `|onchain − ref| ≤ ref · 1e-17 + 1` (ten times the observed maximum) and `onchain + 1 ≥ ref`.

**Rounding behavior:** errors only go one way. The on-chain accumulator is never lower than the exact value: PRBMath's `exp2` result is rounded down, so dividing by it gives a slightly larger quotient. The vault therefore never under-reports recent spending, which is the conservative direction for a velocity cap. This corrects the Phase 1 README, which said decay "rounds down / favors the spender".

## 4. Remaining known limitations (unchanged)
- tUSD8 on Aevum is an upgradeable proxy. Non-standard behaviour makes transfers revert rather than mis-account.
- A Receipt proves payment and authorization, not data correctness.
- Failed transactions emit no events.
- `requestId == 0` is accepted once.
- No external audit.
