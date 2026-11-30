# Roadmap

## Delivery priority

**Hackathon submission target: 2026-12-10 (Taiwan time).** 2026-12-11 is buffer only.

The MVP remains frozen around the existing PR #11 contracts and PR #12 application layer. Do not start the optional Guardian approval gate until required Harness Engineering (#13), the live Aevum payment path, and all five demo scenarios have passed on Aevum Testnet.

| Phase | Component | Status |
|---|---|---|
| 1 | Core contracts: ServiceRegistry, PolicyVault, unit/fuzz/invariant tests | ✅ |
| 2 | Aevum Testnet deployment and contract-level on-chain smoke test | ✅ within its documented scope ([DEPLOYMENT](DEPLOYMENT.md)); no application-level live payment yet |
| 3 | Application layer: Provider API (x402-style HTTP 402), MCP server (Claude/Codex), ops indexer, Owner Dashboard | ✅ on local Anvil; live Aevum integration is the current delivery priority |
| 4 | Harness H1, H3, H4 (outcome envelope, payment journal, no-double-pay reconciliation) | ✅ implemented and locally validated (PR #14) |
| 5 | Compatibility M1/M2 (component manifest, Impact engine) | ✅ merged (PR #15); **Compatibility M3 Replay** pending (separate from Codex Migration M3) |
| 6 | M1: H2 signing boundary → read-only preflight → Owner-approved setup → first limited live Claude purchase | ✅ **PASS** 2026-11-27 (tx `0xc50573fd…4ee9`, block 4,220,308). Scripted MCP client (route a), RPC-only verification; no velocity enforcement shown. [AEVUM_LIVE_MILESTONE1 §6](AEVUM_LIVE_MILESTONE1.md) |
| 7 | H5: Provider RPC-vs-explorer settlement cross-verification | ✅ implemented and locally validated (#20). Historical M1 explorer corroboration PASS (read-only). A live H5-gated delivery is still pending |
| 8 | H6: disagreement ledger and lost-acknowledgement recovery (`recover_payment`) | ✅ implemented and locally validated (#22). **H1–H6 are now implemented and locally validated**; historical M1 explorer corroboration PASS. A live H5-gated delivery and a live H6 recovery are still pending |
| now | Full-demo Owner setup (ten-payment budget proposal) and the five demo scenarios (velocity 30,000 raw / 120 s), including a Claude Code-driven payment | Required for the full demo and to close #13. Funding after M1: faucet 0.10 tUSD8 to `pm-owner`, `approve`+`deposit(90000)`, `setOwnerCap(140000)`, `setVelocity(30000, 120)`; 7 setup + 3 in-demo Owner transactions ([DEMO_RUNBOOK Part B](DEMO_RUNBOOK.md)); a proposal, not authorization |
| 9 | Codex journal migration: M0 forensic inspection, M1 rehearsal, M2 cutover | M0 ✅ PASS; M1 ✅ PASS (closeout review conditional, caveats recorded); M2 ✅ **PASS** 2026-11-30 (`abad927`, [run sheet](CODEX_MIGRATION_M2_RUN_SHEET.md)). The old journal is kept as the rollback reference |
| 10 | **Codex Migration M3**: plugin checklist B1 approved build, B2 session file, B3 security boundary | Pending Owner authorization; timebox 2026-11-30 → 2026-12-01 ([plugins/ACCEPTANCE §C](../plugins/ACCEPTANCE.md)). Then **stop all plugin work** |
| conditional stretch | Quorum-gated Risk Attestation using 2-of-3 role-specific Guardian evaluations | Only after #13 and all five Aevum demo scenarios pass; timebox 2026-12-05 to 2026-12-06 (maximum ~12 engineering hours); otherwise defer |
| post-MVP | Standalone Evidence CLI | Not required for the hackathon demo; audit JSON and receipt verification already exist in the application flow |
| later | On-chain M-of-N Guardian verification / threshold authorization | Requires a separate contract or smart-account design; not part of this hackathon |

## Hackathon critical path (Owner-approved order, 2026-11-30)

After the plugin checklist (row 10) passes, the remaining work runs in exactly this order:

1. **Vault/tUSD8 top-up plan.** Prepare a proposal only. No funding without Owner approval.
2. **Attack scenario runner.**
3. **Dashboard polish.**
4. **README.**
5. **Stranger install test.**

Nothing may be reordered, and no new security gates or verification layers may be added to this path. Hardening items are tracked in [KNOWN_LIMITATIONS](KNOWN_LIMITATIONS.md) as post-hackathon work.

## Conditional stretch: 2-of-3 Guardian Approval Gate

This is an optional, timeboxed extension of the existing EIP-712 Risk Attestation—not a change to the hackathon MVP.

- **Guardian roles:** Security, Financial Risk, and Task Intent.
- **Heterogeneity:** use different model providers where practical and distinct role-specific prompts/context and evidence inputs. In v1, all three Guardian evaluations share **one Attestor process**, host, deployment, control plane, and signing authority; they are not independent failure domains. Three copies of one model sharing the same context do not count as meaningfully heterogeneous evaluations.
- **Quorum:** at least 2 of the 3 Guardian evaluations must approve the same canonical off-chain approval envelope before the Attestor may issue a higher-tier attestation.
- **Existing on-chain mechanism:** the Attestor then signs the existing `RiskAttestation` EIP-712 structure. No Solidity change is required for this first version.
- **What the attestation means:** it authorizes a time-bounded risk tier for a specific session and session generation. It is a session-level risk certificate, **not a fresh vote for each individual payment**. Its lifetime remains subject to the contract's maximum 1-hour TTL and attestor-epoch invalidation.
- **Fallback:** absent, invalid, expired, or insufficient Guardian approval means no higher-tier attestation is issued; the contract falls back to tier 0.
- **Hard limits remain absolute:** OwnerCap, per-transaction cap, session cap, allowlist, expiry, revocation, and the applicable velocity cap remain enforced by PolicyVault.

### Trust boundary

The 2-of-3 quorum is enforced by the off-chain Attestor service. The current PolicyVault verifies the single configured Attestor signature; it does **not** independently verify the three Guardian evaluations/approvals or the quorum. In v1 the three evaluations share one Attestor process and therefore one critical failure domain: a compromised process can bypass the quorum and issue a higher-tier certificate. Different model providers do not change this. The Attestor key remains the on-chain trust root for tier elevation and must have no fund-moving permissions. Actual on-chain M-of-N verification or separately hosted Guardian services/keys are separate future projects and are not included in this timebox.

The Guardian approval bundle should be retained as off-chain audit evidence; its digest may be committed through the existing `dataWatermark` field. The contract treats that field as an opaque reference, not proof that the underlying Guardian review was correct.

The current Aevum deployment has `attestor = 0x0` and `maxTier = 0`. Attempting this stretch on Aevum would therefore require separate, explicit Owner approval for the existing `setTierVelocityCap`, `setMaxTier`, and `setAttestor` transactions. `setAttestor` increments the attestor epoch and invalidates all previously issued attestations. This roadmap does not authorize any of those transactions.

### Start gate and stop rule

Do not begin this work until required Harness Engineering (#13) is complete and all five scenarios are demonstrated on Aevum Testnet:

1. A real Claude purchase through the MCP/provider flow has a verified on-chain Receipt.
2. Claude and Codex both make successful payments from the shared Owner budget.
3. A burst payment is blocked by `VelocityCapExceeded`, then a retry succeeds after decay.
4. The Owner revokes Claude and Codex continues to pay successfully.
5. An injected RPC broadcast-acknowledgement timeout is reconciled against the original requestId/transaction; exactly one Receipt, one matching Transfer, one Owner-spend increment, and one delivery occur, with no second payment.

If—and only if—all five scenarios pass, allow up to two days (**2026-12-05–2026-12-06, maximum ~12 engineering hours**) for the Guardian/Attestor integration. If the scope is not complete within that timebox, stop and leave it in the README roadmap. It must not delay the 2026-12-10 submission.

The required harness architecture, transaction state machine, evidence cross-check, disagreement ledger, failure model, and fault-injection acceptance criteria are specified in [docs/HARNESS_ENGINEERING.md](HARNESS_ENGINEERING.md).

## Future directions (not hackathon MVP items)

- **Reusable Agent Consensus Skill** for risk-gated authorization across Claude, Codex, and other runtimes.
- **Agent-to-Agent Identity**
- **Evidence-based Trust**
- **Independent Verifiers**
- **Reputation and Accountability**
- **On-chain M-of-N Guardian verification / threshold authorization**

### Backlog: Evaluate Google Research Harness² for agent harness optimization

| Field | Value |
|---|---|
| Reference | https://github.com/google-research/harness2 |
| Priority | Low |
| Status | Deferred |
| Target | Post-hackathon, after Codex Migration M3 acceptance ([KNOWN_LIMITATIONS](KNOWN_LIMITATIONS.md) L4) |

**Question:** can Harness² improve the reliability and consistency of the Claude Code and Codex agents through systematic optimization of their harness (instructions and skills)?

**Possible future scope:**
- Proposer-based optimization of instructions and skills.
- Evaluating candidate harnesses.
- Comparing agent task success rate and execution cost.
- ProofMeter's deterministic acceptance tests as hard selection gates.
- Synthetic ProofMeter environments, such as local Anvil fixtures.
- Human review of every proposed improvement.

**Constraints:**
- No production integration now, and no new runtime dependency.
- No automatic changes to payment logic, Solidity, MCP security boundaries or signing configuration.
- It does not replace any existing ProofMeter acceptance test.
- Security acceptance never uses sandbox-bypass executors.

Harness² is an optional future research direction, not a ProofMeter dependency. It needs no new architecture or security skill.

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
