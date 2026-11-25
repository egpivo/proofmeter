# Implementation Plan

Issue specifications. Created as GitHub issues #1–#10 (in this order) on 2026-11-22; dependencies refer to those numbers. Total estimate: 110 engineering hours.

| # | Title | Estimate (h) | Depends on |
|---|---|---|---|
| 1 | Repository bootstrap and CI | 4 | none |
| 2 | Core contracts: ServiceRegistry and PolicyVault | 16 | #1 |
| 3 | Security and invariant testing | 12 | #2 |
| 4 | Aevum deployment and verification | 6 | #2 |
| 5 | Provider API with HTTP 402 payment flow | 16 | #4 |
| 6 | MCP server integration | 12 | #5 |
| 7 | Risk Attestor | 12 | #4 |
| 8 | Evidence CLI | 10 | #4 |
| 9 | Owner dashboard | 14 | #4,#8 |
| 10 | Demo and submission | 8 | #5,#6,#7,#8,#9 |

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

## 7. Risk Attestor

- Estimate: 12h · Depends on: #4 · Area: attestor

Acceptance criteria:
- [ ] Off-chain signer producing EIP-712 RiskAttestation (domain: "ProofMeter PolicyVault", "1", chainId 44005, vault)
- [ ] Binds session + current generation; short validUntil
- [ ] Consumes off-chain failed-request telemetry (failed txs emit no events)
- [ ] dataWatermark = dataset/version hash; documented as reference, not truth proof
- [ ] Key isolation: attestor key has no vault permissions

## 8. Evidence CLI

- Estimate: 10h · Depends on: #4 · Area: evidence-cli

Acceptance criteria:
- [ ] packages/evidence-cli: fetch Receipt logs by vault / requestId
- [ ] Cross-check against registry ServiceRegistered/ServiceUpdated history (price + payee at version)
- [ ] Verify token Transfer log matches Receipt amount/payee in same tx
- [ ] Export JSON evidence bundle; state explicitly that it does not prove API data correctness

## 9. Owner dashboard

- Estimate: 14h · Depends on: #4,#8 · Area: dashboard

Acceptance criteria:
- [ ] apps/dashboard: vault balance, ownerCap/ownerSpent, live decaying accumulator vs tier caps
- [ ] Sessions table with generation, caps, expiry, revoke action
- [ ] Receipt feed with explorer links

## 10. Demo and submission

- Estimate: 8h · Depends on: #5,#6,#7,#8,#9 · Area: demo

Acceptance criteria:
- [ ] Scripted demo: Claude and Codex keys pay from one vault; Claude payment visibly changes shared state; revoke Claude, Codex continues
- [ ] Recorded walkthrough + README update with deployed addresses
- [ ] Make repository public (requires explicit owner approval)

