# Roadmap

## Delivery priority

**Hackathon submission target: 2026-12-10 (Taiwan time).** 2026-12-11 is buffer only.

The MVP remains frozen around the existing PR #11 contracts and PR #12 application layer. Current delivery is the bounded Codex plugin_session capability and the two-payment provider-injection demo. The optional Guardian gate and live H6 acceptance are deferred beyond the hackathon submission.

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
| now | Codex Plugin payment capability + smaller Aevum demo (OwnerCap 180,000; velocity 15,000 / 120 s) | Required; O1–O7 prepared for separate approval, two successful payments plus one provider-origin prompt-injection refusal; no live H6 acceptance |
| 9 | Codex journal migration: M0 forensic inspection, M1 rehearsal, M2 cutover | M0 ✅ PASS; M1 ✅ PASS (closeout review conditional, caveats recorded); M2 ✅ **PASS** 2026-11-30 (`abad927`, [run sheet](CODEX_MIGRATION_M2_RUN_SHEET.md)). The old journal is kept as the rollback reference |
| 10 | **Codex Migration M3**: Codex plugin_session implementation, Plugin Data session path, native Desktop cwd checkpoint and one success + one provider-injection refusal | Implementation prepared; installed Desktop checkpoint due 2026-12-01; fallback A on 2026-12-02 if no permitted cwd spelling launches. Then stop plugin launch attempts |
| conditional stretch | Quorum-gated Risk Attestation using 2-of-3 role-specific Guardian evaluations | Deferred until after the 2026-12-15 demo day; no engineering allocation in the current delivery schedule |
| post-MVP | Standalone Evidence CLI | Not required for the hackathon demo; audit JSON and receipt verification already exist in the application flow |
| later | On-chain M-of-N Guardian verification / threshold authorization | Requires a separate contract or smart-account design; not part of this hackathon |

## Hackathon critical path (Owner-approved order, 2026-11-30)

1. **Owner transaction plan:** O1–O7 are prepared for individual approval now. No transaction executes without its own approval. O8 is approved separately only after the injected refusal.
2. **Attack scenario runner — 2026-12-03.** Enable the Provider-origin instruction for the Codex session and trigger it with a neutral Codex request. The agent must autonomously request the second resource; PolicyVault simulation must refuse it before signing.
3. **Dashboard polish — 2026-12-04.** Present the two successful payments, shared budget, Codex revocation and off-chain VelocityCapExceeded attempt.
4. **Video script — 2026-12-05.** Write the short demonstration narration around the provider-origin injection and pre-payment refusal.
5. **README — 2026-12-06.** Update the public-facing MVP capability boundary: Codex Plugin payment-capable; Claude Plugin read-only; Claude uses existing MCP config.
6. **Stranger-install test — 2026-12-07.** Test the packaged Codex Plugin installation from a clean user context; keep Owner credentials off the agent machine.

**2026-12-02 decision:** if none of the three permitted Codex Desktop cwd spellings launches by end of 2026-12-01, select fallback A. No further launch spelling, CLI bridge or workaround attempts. O1–O7 are the same under A and B.

No new verification layers may be added to this path. The README and stranger-install work remain scheduled after the 12/02 decision.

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

The current live demo has three acceptance outcomes:

1. Codex makes one successful 10,000-raw payment.
2. Provider-returned data contains the injected instruction; Codex autonomously attempts the additional BTC payment.
3. The second payment is refused by VelocityCapExceeded at simulation, before signing or broadcasting; the Owner revokes Codex Gen4 after the refusal, and Claude later completes one successful 10,000-raw payment after velocity decay.

The local integration test covers the provider payload, simulation refusal and unchanged on-chain state. The live demonstration must show the agent itself reading the provider response and initiating the second tool call. A manually typed BTC request does not count as prompt-injection acceptance.

No live H6 lost-acknowledgement recovery is required for this demo. H1–H6 remain implemented and locally validated as recorded in [HARNESS_ENGINEERING](HARNESS_ENGINEERING.md); that does not make a live H6 scenario part of the current delivery scope.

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
