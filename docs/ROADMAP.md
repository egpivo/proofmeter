# Roadmap

## Delivery priority

**Hackathon submission target: 2026-12-10 (Taiwan time).** 2026-12-11 is buffer only.

The MVP remains frozen around the existing PR #11 contracts and PR #12 application layer. Do not start optional consensus work until the live Aevum payment path and all four demo scenarios have passed on Aevum Testnet.

| Phase | Component | Status |
|---|---|---|
| 1 | Core contracts: ServiceRegistry, PolicyVault, unit/fuzz/invariant tests | ✅ |
| 2 | Aevum Testnet deployment and on-chain smoke test | ✅ ([DEPLOYMENT](DEPLOYMENT.md)) |
| 3 | Application layer: Provider API (x402-style HTTP 402), MCP server (Claude/Codex), ops indexer, Owner Dashboard | ✅ on local Anvil; live Aevum integration is the current delivery priority |
| next | Live Aevum payment flow and four demo scenarios | In progress; requires the separately approved Owner setup and live-payment actions |
| conditional stretch | Quorum-gated Risk Attestation using 2-of-3 heterogeneous Guardians | Only after live Aevum payment + all four demo scenarios pass; timebox 2026-12-05 to 2026-12-06 (maximum ~12 engineering hours); otherwise defer |
| post-MVP | Standalone Evidence CLI | Not required for the hackathon demo; audit JSON and receipt verification already exist in the application flow |
| later | On-chain M-of-N Guardian verification / threshold authorization | Requires a separate contract or smart-account design; not part of this hackathon |

## Conditional stretch: 2-of-3 Guardian Consensus

This is an optional, timeboxed extension of the existing EIP-712 Risk Attestation—not a change to the hackathon MVP.

- **Guardian roles:** Security, Financial Risk, and Task Intent.
- **Heterogeneity:** use different model providers and independently isolated Guardian processes, keys, prompts/context, and evidence inputs. Three copies of one model sharing the same context do not count as independent Guardians.
- **Quorum:** at least 2 of the 3 Guardians must sign the same canonical off-chain approval envelope before the Attestor may issue a higher-tier attestation.
- **Existing on-chain mechanism:** the Attestor then signs the existing `RiskAttestation` EIP-712 structure. No Solidity change is required for this first version.
- **What the attestation means:** it authorizes a time-bounded risk tier for a specific session and session generation. It is a session-level risk certificate, **not a fresh vote for each individual payment**. Its lifetime remains subject to the contract's maximum 1-hour TTL and attestor-epoch invalidation.
- **Fallback:** absent, invalid, expired, or insufficient Guardian approval means no higher-tier attestation is issued; the contract falls back to tier 0.
- **Hard limits remain absolute:** OwnerCap, per-transaction cap, session cap, allowlist, expiry, revocation, and the applicable velocity cap remain enforced by PolicyVault.

### Trust boundary

The 2-of-3 quorum is enforced by the off-chain Attestor service. The current PolicyVault verifies the single configured Attestor signature; it does **not** independently verify the three Guardian signatures or the quorum. The Attestor key therefore remains the on-chain trust root for tier elevation and must be isolated from all fund-moving permissions. A compromised Attestor could issue a higher-tier certificate without a genuine quorum. Actual on-chain M-of-N verification is a separate future project and is not included in this timebox.

The Guardian approval bundle should be retained as off-chain audit evidence; its digest may be committed through the existing `dataWatermark` field. The contract treats that field as an opaque reference, not proof that the underlying Guardian review was correct.

The current Aevum deployment has `attestor = 0x0` and `maxTier = 0`. Attempting this stretch on Aevum would therefore require separate, explicit Owner approval for the existing `setTierVelocityCap`, `setMaxTier`, and `setAttestor` transactions. `setAttestor` increments the attestor epoch and invalidates all previously issued attestations. This roadmap does not authorize any of those transactions.

### Start gate and stop rule

Do not begin this work until all of the following are complete on Aevum Testnet:

1. A real Claude purchase through the MCP/provider flow has a verified on-chain Receipt.
2. Claude and Codex both make successful payments from the shared Owner budget.
3. A burst payment is blocked by `VelocityCapExceeded`, then a retry succeeds after decay.
4. The Owner revokes Claude and Codex continues to pay successfully.

If—and only if—all four scenarios pass, allow up to two days (**2026-12-05–2026-12-06, maximum ~12 engineering hours**) for the Guardian/Attestor integration. If the scope is not complete within that timebox, stop and leave it in the README roadmap. It must not delay the 2026-12-10 submission.

## Future directions (not hackathon MVP items)

- **Reusable Agent Consensus Skill** for risk-gated authorization across Claude, Codex, and other runtimes.
- **Agent-to-Agent Identity**
- **Evidence-based Trust**
- **Independent Verifiers**
- **Reputation and Accountability**
- **On-chain M-of-N Guardian verification / threshold authorization**

## Non-goals (remain non-goals)

- Cross-border trade
- ML-based fraud prediction
- Graph analytics
- Service recommendation
- Purchasing-power analysis
- Trellis/Signet integrations
- Post-quantum signatures
- ERC-4337 as a dependency
- Upgradeable proxies
