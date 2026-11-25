# Implementation Plan

Issue specifications. Issues #1–#10 were created on 2026-11-22; Issue #13 is the later cross-cutting harness phase. Dependencies refer to GitHub issue numbers. Original estimates total 110 engineering hours; the required live harness work is tracked separately in Issue #13 and governed by [docs/ROADMAP.md](ROADMAP.md).

| # | Title | Estimate (h) | Depends on |
|---|---|---|---|
| 1 | Repository bootstrap and CI | 4 | none |
| 2 | Core contracts: ServiceRegistry and PolicyVault | 16 | #1 |
| 3 | Security and invariant testing | 12 | #2 |
| 4 | Aevum deployment and verification | 6 | #2 |
| 5 | Provider API with HTTP 402 payment flow | 16 | #4 |
| 6 | MCP server integration | 12 | #5 |
| 7 | Optional 2-of-3 Guardian Risk Attestor stretch | 12 | #4,#13; gated on all five live scenarios |
| 8 | Post-MVP Evidence CLI | 10 | #4; not a demo dependency |
| 9 | Owner dashboard | 14 | #4,#5,#6 |
| 10 | Demo and submission | 8 | #5,#6,#9,#13 |
| 13 | Required Live Aevum Harness Engineering & Resilience | TBD | #5,#6 |

## 1. Repository bootstrap and CI

- Estimate: 4h · Depends on: none · Area: bootstrap,ci
- Status: DONE in Phase 1 (branch feat/phase1-core-contracts).

Acceptance criteria:
- [x] Foundry project under contracts/ with pinned forge-std v1.11.0, OpenZeppelin v5.4.0, prb-math v4.1.0 (submodules)
- [x] MIT LICENSE, NOTICE, .gitignore, .env.example, monorepo placeholders
- [x] GitHub Actions: forge fmt --check, forge build, forge test (ci profile: 5000 fuzz runs, 512x128 invariants)
- [ ] CI green on first PR
- [ ] Make repository public before competition submission (owner approval required)

## 2. Core contracts: ServiceRegistry and PolicyVault

- Estimate: 16h · Depends on: #1 · Area: contracts
- Status: DONE in Phase 1.

Acceptance criteria:
- [x] ServiceRegistry: provider-owned registration, versioned updates, permanent deactivation, custom errors, distinct events
- [x] PolicyVault: immutable owner, deposit/withdraw, lifetime ownerCap, sessions with generations, generation-scoped allowlist
- [x] One Owner-wide UD60x18 decaying accumulator; tier caps; EIP-712 RiskAttestation with tier-0 fallback
- [x] pay() with price + version confirmation, checks in spec order, CEI, nonReentrant, exact delta check, Receipt
- [x] docs/CONTRACT_INTERFACES.md, docs/STORAGE_LAYOUT.md

## 3. Security and invariant testing

- Estimate: 12h · Depends on: #2 · Area: security,testing
- Status: core DONE; follow-ups open.

Acceptance criteria:
- [x] 9 mandatory tests + extended matrix (docs/TEST_MATRIX.md), 60 tests passing
- [x] Invariant handler with valid/invalid payments over 3 sessions, fail_on_revert=true, non-vacuity guard
- [ ] Run Slither / Aderyn and triage findings
- [ ] Differential test of decay against an off-chain high-precision reference
- [ ] External review before mainnet-like usage

## 4. Aevum deployment and verification

- Estimate: 6h · Depends on: #2 · Area: deployment,aevum

Acceptance criteria:
- [ ] Obtain testnet gas + tUSD8 (faucet limits TODO(verify))
- [ ] Deploy ServiceRegistry + PolicyVault with script/Deploy.s.sol; record tx hashes in deployments/aevum-testnet.json
- [ ] Verify sources on Blockscout explorer (forge verify-contract --verifier blockscout)
- [ ] Execute an end-to-end payment and confirm Receipt on explorer
- [ ] Resolve remaining TODO(verify) rows in docs/AEVUM_VERIFICATION.md (bundler, x402 facilitator, ERC-8004, faucet)

## 5. Provider API with HTTP 402 payment flow

- Estimate: 16h · Depends on: #4 · Area: provider-api

Acceptance criteria:
- [ ] packages/provider-api: 402 response carries serviceId, price (raw units), service version, requestId, vault-agnostic payment instructions
- [ ] Server serves the resource only after observing a confirmed Receipt with matching requestId/serviceId/amount/version
- [ ] x402-style flow (no official Aevum facilitator verified); swap in facilitator if verified later
- [ ] Idempotency on requestId; tests against anvil fork

## 6. MCP server integration

- Estimate: 12h · Depends on: #5 · Area: mcp

Acceptance criteria:
- [ ] packages/mcp-server exposing quote / pay / budget_status tools backed by one session key
- [ ] Key material never logged; per-runtime config
- [ ] Integration test: Claude and Codex instances share one vault; revoking one leaves the other working

## 7. Optional 2-of-3 Guardian Risk Attestor stretch

- Estimate: maximum 12 engineering hours across 2026-12-05–2026-12-06.
- Depends on: required Harness Engineering (#13) and all five Aevum demo scenarios passing on Aevum Testnet.
- Area: attestor, guardian-consensus.
- **Not an MVP dependency.** If the gate is not met, or the work is not complete within the timebox, defer it to the README/roadmap. Do not delay the 2026-12-10 submission.
- **No Solidity changes:** reuse the existing EIP-712 `RiskAttestation`.

### Proposed design

- Three role-specific Guardian evaluations: Security, Financial Risk, and Task Intent. Use different model providers where practical and distinct prompts/context/evidence. In v1 they share one Attestor process, host, deployment, control plane, and signing authority; they are not independent failure domains.
- At least 2 of 3 Guardian evaluations approve the same canonical off-chain approval envelope before the Attestor may issue a higher-tier certificate.
- The Attestor verifies the quorum and signs the existing `RiskAttestation`, bound to the session and current generation, with the existing maximum 1-hour TTL and attestor-epoch rules.
- This is a **session-level risk-tier certificate, not a per-payment vote**.
- If quorum is absent or invalid, no higher-tier certificate is issued and PolicyVault falls back to tier 0. All existing Owner/session/service/velocity limits remain enforced.
- Retain the Guardian decision bundle off-chain; `dataWatermark` may commit to its digest.

### Trust boundary

The quorum is enforced off-chain by one Attestor process. PolicyVault verifies only the configured Attestor signature; it does not independently verify Guardian approvals or the 2-of-3 threshold. All three Guardian evaluations share one process, host, deployment, control plane, and signing authority; a compromised Attestor process can bypass the quorum. The Attestor key remains a trust root for tier elevation and must have no fund-moving permissions. This is a policy gate, not BFT. On-chain M-of-N verification or separately hosted Guardian failure domains are explicitly outside this timebox.

### Start gate

Do not start until required Harness Engineering (#13) is complete and the following five Aevum Testnet scenarios pass:
1. A real Claude MCP/provider purchase with independently verified Receipt.
2. Claude and Codex both pay from the shared Owner budget.
3. A burst is blocked by `VelocityCapExceeded` and a retry succeeds after decay.
4. Owner revokes Claude and Codex continues to pay.
5. An injected RPC broadcast-acknowledgement timeout is reconciled against the original transaction/requestId, with exactly one Receipt, one matching Transfer, one Owner-spend increment, and one delivery.

## 8. Post-MVP Evidence CLI

- Estimate: 10h · Depends on: #4 · Area: evidence-cli.
- **Not required for the hackathon demo:** the Provider/API flow already verifies payment receipts and emits audit JSON. Keep the standalone CLI deferred unless a later user need justifies it.

### Future acceptance criteria

- [ ] packages/evidence-cli: fetch Receipt logs by vault / requestId
- [ ] Cross-check against registry ServiceRegistered/ServiceUpdated history (price + payee at version)
- [ ] Verify token Transfer log matches Receipt amount/payee in same tx
- [ ] Export JSON evidence bundle; state explicitly that it does not prove API data correctness

## 9. Owner dashboard

- Estimate: 14h · Depends on: #4,#5,#6 · Area: dashboard

Acceptance criteria:
- [ ] apps/dashboard: vault balance, ownerCap/ownerSpent, live decaying accumulator vs tier caps
- [ ] Sessions table with generation, caps, expiry, revoke action
- [ ] Receipt feed with explorer links

## 10. Demo and submission

- Estimate: 8h · Depends on: #5,#6,#9,#13 · Area: demo.
- Risk Attestor (#7) and standalone Evidence CLI (#8) are not prerequisites.

Acceptance criteria:
- [ ] Claude and Codex both pay from one shared vault and the dashboard reflects the shared state.
- [ ] A burst payment is blocked by `VelocityCapExceeded`.
- [ ] A retry succeeds after the velocity accumulator decays.
- [ ] Owner revokes Claude; Codex continues paying successfully.
- [ ] Inject one RPC broadcast-acknowledgement timeout after upstream acceptance; reconcile the original requestId/transaction and prove there is exactly one Receipt, one matching Transfer, one Owner-spend increment, and one delivery.
- [ ] Recorded walkthrough + README update with deployed addresses.
- [ ] Make repository public (requires explicit owner approval).


## 13. Required Live Aevum Harness Engineering & Resilience

- **Required for live Aevum payments and demo; not a stretch goal.**
- Depends on #5 Provider API and #6 MCP server; uses the deployed contracts from #4.
- No Solidity changes. No Owner transactions without separate explicit approval.
- Full specification and current gaps: [docs/HARNESS_ENGINEERING.md](HARNESS_ENGINEERING.md).

Acceptance criteria:
- [ ] Immediately before every live signature, freshly verify RPC chain ID 44005, transaction chain ID 44005, exact Owner-approved PolicyVault destination, signer identity, and vault preflight/code identity; fail closed on unknown/unavailable state.
- [ ] Durable payment state machine and intent journal; sign locally, derive the tx hash from serialized signed bytes, and persist hash + nonce + requestId + quote/calldata binding before broadcast. Preserve state across restart; protect any retained signed raw transaction as a bearer authorization (mode 600, never logged).
- [ ] After broadcast, wait for confirmation. On timeout, reconcile the precomputed transaction hash, sender nonce/pending state, PolicyVault.isRequestIdUsed(requestId), and matching Receipt before any retry. If rebroadcasting, use only the exact same signed raw transaction/hash/nonce. Never create a fresh requestId or second payment while the first outcome is ambiguous.
- [ ] Provider verifies settlement independently through RPC and Aevum explorer API, including block identity, PolicyVault Receipt, and matching tUSD8 Transfer; no resource delivery on disagreement or unresolved explorer lag.
- [ ] Agent/MCP claims are never treated as payment proof; retain independent Agent-side audit verification.
- [ ] Stable structured refusal/pending responses include reasonCode, stage, retryable, and estimatedRetryAfterSec/retryAt only where meaningful.
- [ ] Versioned disagreement records cover RPC/explorer, Agent/chain, Provider/chain, and reserve Guardian vote splits for later; no learning or adaptive policy in this phase.
- [ ] Fault-injection tests cover wrong chain/vault, pre-sign RPC failure, accepted-then-timeout broadcast, delayed receipt/explorer, mismatch, duplicate requestId, Provider timeout, and process restart.
- [ ] Demo shows one injected RPC timeout recovered without double payment: exactly one successful Receipt, one matching Transfer, one ownerSpent increment, one delivery, and a structured recovery record.
- [ ] README states the bounded-damage limits and explicitly says this is not BFT.
- [ ] Owner transactions and each live payment remain subject to separate explicit Owner approval.
