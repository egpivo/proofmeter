# ProofMeter

ProofMeter lets multiple AI runtimes share **one Owner-controlled tUSD8 budget** on QDay Aevum Testnet. Each runtime (e.g. Claude, Codex) holds its own EOA session key with its own limits; every limit is enforced on-chain by `PolicyVault`, and every successful payment emits an independently verifiable `Receipt` event.

> Repository is currently **private**; it must be made public before competition submission (owner approval required).

## Architecture

```text
 Owner ──deploy/fund/policy──▶ PolicyVault ◀──view── ServiceRegistry ◀── Provider
                                 │  Policy:  ownerCap, sessions (caps, expiry, allowlist, generation)
   claude key ──pay()──▶         │  Recency: ONE shared decaying accumulator (PRBMath UD60x18)
   codex  key ──pay()──▶         │  Payment: checks → effects → SafeERC20 transfer → Receipt
   Attestor ──EIP-712 tier──▶    │  (tier only; invalid ⇒ tier 0; no fund access)
                                 ▼
                              payee            Evidence: Receipt logs (off-chain verification)
```
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Repository structure
```text
contracts/              Foundry project (frozen Solidity; deployed on Aevum Testnet)
packages/shared         ABIs (generated), chain config, payment schema, verifyPayment, audit JSON, summary rules
packages/provider-api   Fastify x402-style HTTP 402 provider (read-only RPC)
packages/mcp-server     MCP tools for Claude / Codex (list_services, get_budget, pay_and_call, get_receipts)
packages/ops-indexer    chunked event indexer + aggregated read-only API for the dashboard
packages/testkit        anvil + fresh local deployment for tests
packages/evidence-cli   future work (placeholder)
apps/dashboard          React + Vite Owner Dashboard
tests/integration       end-to-end tests on local anvil
plugins/                local Claude Code + Codex Desktop plugins (existing stdio MCP; not a public marketplace)
deployments/            verified deployment records
```

## Application layer (Phase 3)
Requires Node ≥ 22.13, pnpm 10 and Foundry (for `anvil` and the contract artifacts).
```bash
(cd contracts && forge build)          # artifacts used by the ABI generator and the anvil test kit
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```
Everything runs against **local anvil only**. The live Aevum vault's owner cap is exhausted by the smoke test, and live signing is disabled. To reproduce locally:
```bash
pnpm --filter @proofmeter/integration-tests demo:local   # anvil :8545 + fresh deployment -> .proofmeter/local-*.json
PROOFMETER_PROVIDER_MODE=single-vault PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json node packages/provider-api/dist/server.js
PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json \
  PROOFMETER_SESSION_LABELS="$(cat .proofmeter/local-labels.json)" node packages/ops-indexer/dist/main.js
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev
```
See [packages/mcp-server/README.md](packages/mcp-server/README.md) for the MCP tools, and [plugins/README.md](plugins/README.md) to load them as local Claude Code / Codex Desktop plugins without writing user-level MCP config.

## Build & test
Requires Foundry ≥ 1.5.0.
```bash
git clone --recurse-submodules https://github.com/egpivo/proofmeter && cd proofmeter/contracts
forge fmt --check
forge build
forge test -vvv                       # fuzz: 1000 runs; invariants: 256 runs x depth 64 = 16,384 handler calls each
FOUNDRY_PROFILE=ci forge test -vvv    # fuzz: 5000 runs; invariants: 512 runs x depth 128 = 65,536 handler calls each (CI)
```
Deployment is recorded in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). It was done with an encrypted keystore (`--account`, `--legacy`), never with a raw private key.

## Contract design summary
- **ServiceRegistry** — providers register `(payee, pricePerCall)`; each update bumps `version`; deactivation is permanent.
- **PolicyVault** — one per Owner (deployer = immutable owner). Lifetime `ownerCap`; per-session `perTxCap`, lifetime `sessionCap`, expiry, allowlist, revocation, generation. One Owner-wide accumulator `acc·2^(-Δt/halfLife) + amount` capped per risk tier. `pay()` requires the caller to confirm price **and** service version. Exact debit/credit verification; storage-based reentrancy guard (Aevum has no TSTORE).

See [CONTRACT_INTERFACES](docs/CONTRACT_INTERFACES.md), [STORAGE_LAYOUT](docs/STORAGE_LAYOUT.md), [TEST_MATRIX](docs/TEST_MATRIX.md).

## Status (Phase 1)
- ✅ Contracts implemented; Phase 1.1 hardening (exact-delta deposit/withdraw, attestation TTL + epoch, deploy preflight, differential decay test, Slither 0.11.3 and Aderyn 0.6.8 (Linux; tool is retired upstream) reviews: 0 high findings — [SECURITY_REVIEW](docs/SECURITY_REVIEW.md))
- ✅ 95 tests passing locally (both profiles; invariant stability stress-tested over 50 seeds, see docs/TEST_MATRIX.md); GitHub Actions `contracts` workflow (Foundry fmt, build, CI-profile tests) runs on every push to `main` and on pull requests, and passes on `main`. The TypeScript packages have no CI; their tests run locally
- ✅ Aevum RPC / tUSD8 / EVM-level checks — [AEVUM_VERIFICATION](docs/AEVUM_VERIFICATION.md)
- ✅ Deployed to QDay Aevum Testnet (chain 44005) on 2026-11-23: ServiceRegistry `0x30a000e602a501AF028249F928a43C5ecBE04EB7`, PolicyVault `0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0` — [DEPLOYMENT](docs/DEPLOYMENT.md), [`deployments/aevum-testnet.json`](deployments/aevum-testnet.json)
- ✅ Contract-level on-chain smoke test executed and passed on 2026-11-23 (cast transactions signed by the Owner: register, deposit, caps, sessions, 3 payments, revocation; 2 revert checks via `eth_call`) — [SMOKE_TEST_PLAN §8](docs/SMOKE_TEST_PLAN.md)
- ✅ Phase 3 application layer (Provider API, MCP server, ops indexer, Owner Dashboard) implemented and tested on local anvil. Live signing is off by default and must be enabled per run
- ✅ Harness H1 (outcome envelope), H3 (payment journal), H4 (no-double-pay reconciliation) implemented and locally validated (PR #14); compatibility manifest and Impact engine M1/M2 merged (PR #15)
- ✅ H2 signing boundary implemented, locally validated and merged (#16); H6 disagreement ledger and lost-acknowledgement recovery implemented and locally validated (#22), so **H1–H6 are implemented and locally validated**; M3 Replay pending — [HARNESS_ENGINEERING §1](docs/HARNESS_ENGINEERING.md)
- ✅ **M1 limited live payment: PASS** (2026-11-27). One 10,000-raw Claude payment went MCP server → Provider HTTP 402 → keystore Session Signer → `PolicyVault.pay` on Aevum, tx [`0xc50573fd…4ee9`](https://explorer-test.qday.info/tx/0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9). It was driven by the scripted MCP client (`purchase:claude`), not by Claude Code, and verified through RPC only (no explorer cross-check until H5). It was a normal payment. H4's timeout recovery path (a lost broadcast acknowledgement, reconciled without a resend) has **not** been exercised live. The tx, Receipt and Transfer are public on-chain evidence; the verification results and delivery metadata are off-chain records. See [AEVUM_LIVE_MILESTONE1 §6](docs/AEVUM_LIVE_MILESTONE1.md) and the [sanitized evidence](deployments/evidence/aevum-m1-claude-payment.json)
- ✅ H5 Provider settlement-evidence cross-verification (RPC vs the pinned Blockscout explorer, required on Aevum before delivery) implemented and locally validated (#20). The **historical M1 transaction is corroborated by the explorer: PASS** (read-only `h5:m1-check`, `agree`); M1's own audit stays RPC-only
- ✅ Multi-tenant hosting: per-Owner PolicyVaults, Tenant API and multi-tenant Provider on one Cloudflare Worker + SQLite Durable Object (Workers Free plan), Owner Dashboard on Netlify (#32–#42)
- ✅ Claude Web and Mobile **read-only** remote MCP (`list_services`, `get_budget`, `get_receipts`; Auth0, tenant-bound) accepted in production on 2026-12-06 (#44) — [sanitized record](deployments/evidence/remote-mcp-readonly-acceptance-20261206.json)
- ⏳ **Two-host MVP target:** Codex Desktop (local signer) and Claude Web/Mobile (hosted session signer) paying autonomously from one shared PolicyVault with independent session identities. Hosted Claude payment is implemented in PR #45 (open, off by default) and not yet accepted live — [release materials](docs/release/README.md)
- ⏳ Not yet done on Aevum: a live H6 lost-acknowledgement recovery, a payment driven by a live Claude host (M1 was driven by the scripted MCP client), and a live prompt-injection refusal (in the live attempt the agent ignored the injected instruction; the refusal is shown only in local tests)
- ⏳ Explorer source verification not done; not externally audited

## Known limitations
- tUSD8 on Aevum is an upgradeable proxy; non-standard behaviour would make payments revert (`TokenTransferMismatch`), not mis-account.
- A Receipt proves payment and authorization, not correct API data delivery. `dataWatermark` is a reference, not a truth proof.
- Failed transactions emit nothing; failed-request telemetry must be collected off-chain.
- Attestations are reusable until `validUntil` (they select a tier, not authorize a payment).
- Accumulator decay matches an exact mpmath reference: measured max relative error ≈ 1.0002e-18 over 90 vectors (asserted tolerance 1e-17). Every observed error went toward a slightly higher accumulator, which is conservative.
- An attestation is a ≤ 1 h session-level certificate that can be reused within its window. Rotating or re-setting the attestor (`attestorEpoch`) revokes all outstanding attestations.
- Velocity caps are bounded at 1e36 raw units; half-life at 365 days.

## Security model: bounded damage, not BFT

ProofMeter treats Agent output, MCP claims, RPC responses, and Provider responses as inputs to verify—not as authority. The harness is responsible for admission, signing constraints, transaction recovery, evidence comparison, and delivery gating. The deployed PolicyVault remains the final enforcement boundary for spending caps.

For one successful payment, the on-chain policy bound is:

**min(perTxCap, sessionRemaining, ownerRemaining, currentVelocityHeadroom(appliedTier))**

The executable transfer is additionally limited by the available vault balance. Cumulative loss through one session is bounded by its remaining session cap and the remaining Owner cap; aggregate loss across all sessions is bounded by the remaining Owner cap. The velocity cap is a decaying rate limit, not a lifetime loss cap.

This is **bounded damage, not Byzantine fault tolerance**:
- A compromised Agent or MCP process can misuse its session authority, but cannot exceed the on-chain caps and allowlist, assuming the deployed contracts behave as reviewed.
- The Provider has no session signing authority. A compromised Provider can withhold or misstate off-chain resource data, but its claim cannot establish settlement; a Receipt still does not prove API data correctness.
- The Attestor has no fund-moving permission. A compromised Attestor may select a higher configured tier, but the Owner/session/payment caps still apply.
- RPC and explorer cross-checking is corroboration, not consensus. Either source can be stale or unavailable; if they disagree, the Provider must withhold delivery and reconcile.
- A process running as the same OS user may still access files available to that user; the session signer is not an OS sandbox.

The required live-payment harness controls and their current implementation gaps are documented in [docs/HARNESS_ENGINEERING.md](docs/HARNESS_ENGINEERING.md).

## Roadmap

The hackathon MVP remains **tier 0 only**. The live Aevum deployment currently has no attestor (`attestor = 0x0`, `maxTier = 0`); payments use a zero `RiskAttestation` and an empty signature. The keystore session signer refuses to sign anything else.

### Conditional stretch after the live demo: 2-of-3 Guardian Approval Gate

Only consider this after required Harness Engineering (#13), the live Aevum payment path, and all five demo scenarios pass. The proposed 2026-12-05–2026-12-06 timebox is at most two days (~12 engineering hours); if it is not complete within that window, defer it and protect the 2026-12-10 submission target.

The low-cost first version reuses the existing EIP-712 `RiskAttestation` without Solidity changes:
- Three heterogeneous Guardians review a session's risk posture: Security, Financial Risk, and Task Intent. Use different model providers where practical and role-specific context/evidence. In v1 all three evaluations share one Attestor process, host, deployment, control plane, and signing authority; they are not independent failure domains.
- At least 2 of 3 Guardian evaluations must approve the same canonical off-chain approval envelope before the Attestor issues a higher-tier certificate.
- The Attestor then signs the existing EIP-712 `RiskAttestation`; the certificate is bound to a session and generation and remains subject to the existing maximum 1-hour TTL and attestor-epoch invalidation.
- This is a **session-level risk-tier authorization, not per-payment voting**. Without a valid certificate, PolicyVault falls back to tier 0. OwnerCap, per-transaction/session caps, allowlist, expiry, revocation, and velocity enforcement remain in force.

**Trust boundary:** the quorum is checked off-chain by the single Attestor process. PolicyVault verifies only the configured Attestor signature; it does not verify Guardian approvals or the 2-of-3 quorum itself. A compromised Attestor process can bypass the quorum. The Attestor key remains a trust root for tier elevation and must have no fund-moving permissions. On-chain M-of-N verification or separately hosted Guardian failure domains require a separate future design. Guardian evidence remains off-chain; `dataWatermark` can commit to its digest but is not proof of review correctness. The current Aevum deployment has `attestor = 0x0` and `maxTier = 0`; enabling this stretch would require separate Owner approval for `setTierVelocityCap`, `setMaxTier`, and `setAttestor` (which increments the attestor epoch). This roadmap does not authorize those transactions.

Other future directions:
- **Reusable Agent Consensus Skill**
- **Agent-to-Agent Identity**
- **Evidence-based Trust**
- **Independent Verifiers**
- **Reputation and Accountability**
- **On-chain M-of-N Guardian verification / threshold authorization**

The required live Aevum harness phase (Issue #13) is part of MVP delivery; see [docs/HARNESS_ENGINEERING.md](docs/HARNESS_ENGINEERING.md). The standalone Evidence CLI is also post-MVP; the existing application flow already produces audit JSON and verifies payment receipts. See [docs/ROADMAP.md](docs/ROADMAP.md).

## License
MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
