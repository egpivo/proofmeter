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
contracts/      Foundry project (src/, test/, script/, lib/ submodules)
packages/       provider-api, mcp-server, evidence-cli  (placeholders)
apps/dashboard  (placeholder)
docs/           architecture, interfaces, storage, tests, Aevum verification, plan, roadmap
deployments/    verified deployment records (none yet)
```

## Build & test
Requires Foundry ≥ 1.5.0.
```bash
git clone --recurse-submodules https://github.com/egpivo/proofmeter && cd proofmeter/contracts
forge fmt --check
forge build
forge test -vvv                       # fuzz: 1000 runs; invariants: 256 runs x depth 64 = 16,384 handler calls each
FOUNDRY_PROFILE=ci forge test -vvv    # fuzz: 5000 runs; invariants: 512 runs x depth 128 = 65,536 handler calls each (CI)
```
Deploy (not yet executed): `cp .env.example .env` (only `OWNER_PRIVATE_KEY` and optionally `REGISTRY_ADDRESS`; chain ID 44005 and the tUSD8 address are hard-coded preflight checks), then
`forge script script/Deploy.s.sol --rpc-url aevum --broadcast --private-key $OWNER_PRIVATE_KEY` from `contracts/`.

## Contract design summary
- **ServiceRegistry** — providers register `(payee, pricePerCall)`; each update bumps `version`; deactivation is permanent.
- **PolicyVault** — one per Owner (deployer = immutable owner). Lifetime `ownerCap`; per-session `perTxCap`, lifetime `sessionCap`, expiry, allowlist, revocation, generation. One Owner-wide accumulator `acc·2^(-Δt/halfLife) + amount` capped per risk tier. `pay()` requires the caller to confirm price **and** service version. Exact debit/credit verification; storage-based reentrancy guard (Aevum has no TSTORE).

See [CONTRACT_INTERFACES](docs/CONTRACT_INTERFACES.md), [STORAGE_LAYOUT](docs/STORAGE_LAYOUT.md), [TEST_MATRIX](docs/TEST_MATRIX.md).

## Status (Phase 1)
- ✅ Contracts implemented; Phase 1.1 hardening (exact-delta deposit/withdraw, attestation TTL + epoch, deploy preflight, differential decay test, Slither 0.11.3 and Aderyn 0.6.8 (Linux; tool is retired upstream) reviews: 0 high findings — [SECURITY_REVIEW](docs/SECURITY_REVIEW.md))
- ✅ 95 tests passing locally (both profiles; invariant stability stress-tested over 50 seeds, see docs/TEST_MATRIX.md); GitHub Actions has not run yet (account billing)
- ✅ Aevum RPC / tUSD8 / EVM-level checks — [AEVUM_VERIFICATION](docs/AEVUM_VERIFICATION.md)
- ✅ Deployed to QDay Aevum Testnet (chain 44005) on 2026-11-23: ServiceRegistry `0x30a000e602a501AF028249F928a43C5ecBE04EB7`, PolicyVault `0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0` — [DEPLOYMENT](docs/DEPLOYMENT.md), [`deployments/aevum-testnet.json`](deployments/aevum-testnet.json)
- ✅ Contract-level on-chain smoke test executed and passed on 2026-11-23 (cast transactions signed by the Owner: register, deposit, caps, sessions, 3 payments, revocation; 2 revert checks via `eth_call`) — [SMOKE_TEST_PLAN §8](docs/SMOKE_TEST_PLAN.md)
- ⏳ No application-level end-to-end payment test (agent → provider API → on-chain pay) has been run
- ⏳ Explorer source verification not done; not externally audited
- ⏳ TypeScript components not started (by design)

## Known limitations
- tUSD8 on Aevum is an upgradeable proxy; non-standard behaviour would make payments revert (`TokenTransferMismatch`), not mis-account.
- A Receipt proves payment and authorization, not correct API data delivery. `dataWatermark` is a reference, not a truth proof.
- Failed transactions emit nothing; failed-request telemetry must be collected off-chain.
- Attestations are reusable until `validUntil` (they select a tier, not authorize a payment).
- Accumulator decay matches an exact mpmath reference: measured max relative error ≈ 1.0002e-18 over 90 vectors (asserted tolerance 1e-17). Every observed error went toward a slightly higher accumulator, which is conservative.
- An attestation is a ≤ 1 h session-level certificate that can be reused within its window. Rotating or re-setting the attestor (`attestorEpoch`) revokes all outstanding attestations.
- Velocity caps are bounded at 1e36 raw units; half-life at 365 days.

## Roadmap
Provider API (HTTP 402), MCP server, Claude/Codex integration, Risk Attestor, Evidence CLI, Owner dashboard — see [docs/ROADMAP.md](docs/ROADMAP.md) and issues #1–#10.

## License
MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
