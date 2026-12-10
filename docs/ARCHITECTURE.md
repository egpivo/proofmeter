# Architecture

ProofMeter lets several AI runtimes (e.g. Claude and Codex) spend from **one Owner-controlled tUSD8 budget**, each through its own EOA session key, with every limit enforced on-chain and every successful payment producing a verifiable `Receipt` event.

```text
             Owner (EOA)                       Provider (EOA)
                 │ deploy / fund / policy          │ register / update / deactivate
                 ▼                                  ▼
 ┌──────────────────────────────────┐     ┌──────────────────────┐
 │ PolicyVault (one per Owner)       │────▶│ ServiceRegistry      │
 │  Policy layer   caps, sessions    │ view│  price, payee,       │
 │  Recency layer  shared accumulator│     │  version, active     │
 │  Payment layer  pay() + Receipt   │     └──────────────────────┘
 └──────────────────────────────────┘
     ▲ pay()            ▲ pay()         │ SafeERC20 transfer
  claude key         codex key          ▼
  (session gen n)    (session gen m)   payee  ──► Evidence layer (off-chain: reads Receipt logs)
     ▲ optional EIP-712 RiskAttestation (tier only) signed by Attestor (no fund access)
```

## 1. Policy layer
Owner-only controls in `PolicyVault`:
- **ownerCap / ownerSpent** — lifetime cumulative limit for the whole vault. Never reset by deposits or cap increases; cannot be set below `ownerSpent`.
- **Sessions** — per EOA key: `perTxCap`, lifetime `sessionCap` (per generation), `expiry` (exclusive), service allowlist, `revoked`, `generation`. Recreating a revoked/expired key bumps the generation; allowlist storage is keyed by `(key, generation)` so old permissions never leak.
- **Tiers** — tier 0 cap comes from `setVelocity`; tiers ≥ 1 from `setTierVelocityCap`; `maxTier` bounds what an attestation may select.

## 2. Recency layer
Exactly **one** accumulator per vault, shared by all sessions:

```
acc(t) = acc(t_prev) · 2^(-(t - t_prev)/halfLife) + amount
```

- Stored as PRBMath `UD60x18` where 1.0 == 1 raw token unit (so 1 tUSD8 = `1e6 · 1e18`). 6-decimal amounts are converted with `convert(amount)`; caps likewise.
- Decay is computed lazily in views (`currentAccumulator()`) — it falls with time without any transaction.
- Implementation: `acc.div(exp2(dt/halfLife))`; if the exponent exceeds PRBMath's `exp2` input bound (192), the accumulator is treated as 0.
- Numerical accuracy is checked against an independent mpmath reference (80 digits): 90 vectors, measured maximum relative error ≈ 1.0002e-18 (asserted tolerance 1e-17; see SECURITY_REVIEW.md §3 for units), and the on-chain value was never below the exact value (it errs toward a slightly *higher* accumulator, the conservative direction). See `contracts/test/DecayDifferential.t.sol`.
- `setVelocity` checkpoints the accumulator under the old half-life before switching.
- A payment reverts with `VelocityCapExceeded` if `decayed + amount > cap(appliedTier)`.

## 3. Payment layer
`pay()` performs checks 1–13 in specification order, commits effects (request id, session/owner counters, accumulator), then performs the single token transfer guarded by `nonReentrant` and **exact balance-delta verification** (vault debit == payee credit == amount), then emits `Receipt`.

The `RiskAttestation` only selects a tier. It is a short-lived (≤ 1 h, measured from `issuedAt`) session-level certificate bound to the session key, the session generation and the vault's `attestorEpoch`. Any attestation that is invalid, missing, forged, expired, too long-lived, for the wrong session, from an old generation, from an old epoch, or above `maxTier` silently falls back to tier 0 (`ECDSA.tryRecover`, never reverting). Every `setAttestor` call bumps the epoch, so rotating keys or re-setting the same key revokes every outstanding attestation, including the A → B → A case. The attestor holds no role in any fund-moving or policy function.

`deposit`, `withdraw` and `pay` all verify that both sides of the transfer move by exactly the requested amount.

## 4. Evidence layer
`Receipt(owner, session, serviceId, requestId, payee, amount, serviceVersion, appliedTier, dataWatermark, sessionGeneration, timestamp)` is the authoritative record of a successful payment. Combined with the registry's `ServiceRegistered/ServiceUpdated` events, a verifier can reconstruct exactly which price/payee version was paid under which policy tier.

Limits of evidence (frozen decisions):
- A Receipt proves payment and authorization, **not** that the provider delivered correct API data.
- `dataWatermark` references an off-chain risk dataset/version; it is not proof the data is truthful.
- Failed transactions leave no events. The future Risk Attestor must collect failed-request telemetry off-chain.

## Trust assumptions
- tUSD8 is a standard ERC-20. On Aevum it is an **upgradeable proxy** (see AEVUM_VERIFICATION.md); a future implementation that charges fees or rebases would make payments revert with `TokenTransferMismatch` rather than silently mis-account.
- The registry address is immutable per vault; providers are trusted only for their own services, and price/version confirmation defends against front-running changes.
- Contracts are non-upgradeable.

## 5. Application layer (Phase 3)

Guiding principle: **show humans summaries and exceptions; give agents machine-verifiable payment evidence.** The diagram below is the live-Aevum harness flow. The signature boundary (H2, #16), ambiguous-broadcast recovery (H3/H4, #14; H6, #22) and explorer cross-check (H5, #20) are implemented and merged; see [HARNESS_ENGINEERING §1](HARNESS_ENGINEERING.md) for what has been exercised live.

```text
 Agent Runtime (Claude / Codex)
          │ untrusted intent / MCP request
          ▼
 Harness: identity + policy + signer gate
          │ fresh chain 44005 + exact approved PolicyVault before every signature
          ▼
 Durable transaction state machine
          │ simulate → sign → broadcast → confirm / reconcile; never double-pay
          ▼
 PolicyVault.pay (tier 0) ── Receipt + tUSD8 Transfer
          │
          ▼
 Provider settlement gate ── RPC verification + explorer cross-check
          │ verified only; mismatch/unknown = hold, no delivery
          ▼
 Resource + audit JSON ── Agent independently re-verifies

 Disagreement ledger ◀── RPC/explorer, Agent/chain, Provider/chain mismatches
 Ops indexer ── Receipt + off-chain telemetry ── Owner Dashboard
```

| Package | Role | Signs? |
|---|---|---|
| `packages/shared` | ABIs, chain config, payment schema, RPC verifier, audit schema, telemetry and disagreement types | no |
| `packages/provider-api` | HTTP 402 flow, durable quote/delivery/reconciliation state; RPC + explorer settlement verification is a required live-harness target (#13) | no (read-only sources) |
| `packages/mcp-server` | MCP tools, least-privilege signer; durable transaction state/reconciliation and structured denials are required live-harness targets (#13) | session key only |
| `packages/ops-indexer` | Checkpointed, idempotent event indexer plus the read-only aggregation API for the dashboard | no |
| `apps/dashboard` | React + Vite Owner view; revoke through the Owner's injected wallet | via the user's wallet only |
| `packages/testkit` | Anvil launcher and fresh local deployment with ephemeral in-memory accounts | test only |

**Payment verification (`verifyPayment`).** The provider serves a resource only after all of these pass, using only chain data:
1. The transaction is mined with status success.
2. The RPC and the transaction are on the configured chain.
3. `tx.to` is the vault.
4. Exactly one `Receipt` was emitted by the vault.
5. Its `requestId`, `serviceId`, amount, `serviceVersion` and payee equal the quote.
6. Its `session` is `tx.from`.
7. The same transaction contains exactly one token `Transfer(vault → payee, amount)`.

The provider then adds requestId/quote binding and settlement idempotency. The current PR #12 verifier uses one configured RPC; the required live harness adds an explorer API cross-check and a reconciliation state for source disagreement/lag. A tx hash can settle only one quote (SQLite UNIQUE constraint). Retries with the same (requestId, tx) are idempotent.

**Evidence separation in audit JSON.** `evidence.onchainProves` covers what the Receipt and Transfer prove. `deliveryMetadata` and `evidence.offchainRecorded` cover what the provider self-reports, including the SHA-256 of the body it sent. `evidence.unverified` covers what nothing here proves, most importantly that the data is correct.

**Telemetry.** Failed transactions emit no events. Blocked and failed attempts therefore come only from off-chain `payment_attempts` rows (source `mcp-server` or `provider-api`, with a stage of preflight, simulation, broadcast or provider). The dashboard labels these "Off-chain observed attempt" and never presents them as chain facts.

**Signing policy.**
- The MCP CLI only supports anvil's unlocked accounts (`eth_sendTransaction`), so it holds no key material.
- Tests inject in-memory ephemeral accounts.
- Live Aevum signing is disabled by default and requires the explicit 44005 opt-in after separate Owner approval. The current signer checks configured chain ID and destination; Issue #13 adds a fresh live chain/vault identity check immediately before every signature. When enabled, it must use legacy (type 0) transactions, and `requiresLegacyTx` already selects them.
- There is no private-key environment variable anywhere.

**Visual blocks.** `/ops/visuals` (budget bar plus velocity gauge) and `/ops/timeline` are built by pure functions in `packages/shared/src/visuals.ts` and `meter.ts`.
- Telemetry rows carry `chainTs`, the chain time the agent observed, so they order correctly against Receipts even when wall and chain clocks differ (Anvil time warps).
- Retry estimates and decay curves are always labelled as derived.
- The scripted scenario and its Owner actions are described in [DEMO_RUNBOOK](DEMO_RUNBOOK.md).


## 6. Harness Engineering (required for live Aevum)

The application layer is wrapped by a required harness: identity/signing gate, policy admission, durable transaction state, timeout reconciliation, Provider-owned settlement verification, cross-source evidence checks, structured denials, and a disagreement ledger. Historical note: the original PR #12 code checked chain identity before the signing path rather than at the signature boundary, had no durable ambiguous-broadcast recovery state, and verified through RPC only. H1–H6 (#14, #16, #20, #22) have since closed those gaps; live-exercise status is tracked in HARNESS_ENGINEERING §1.

See [HARNESS_ENGINEERING.md](HARNESS_ENGINEERING.md) for the target state machine, no-double-pay rules, exact evidence comparisons, loss bounds, fault-injection suite, and Owner approval boundary. The harness does not change Solidity and does not authorize Owner transactions.
