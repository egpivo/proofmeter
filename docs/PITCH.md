# ProofMeter

**Set rules once. Let agents pay.**

ProofMeter lets a team give multiple AI runtimes—such as Claude and Codex—separate, bounded session authority to spend from one Owner-controlled data budget. The Owner sets policy once; agents can then purchase metered data or services without asking for human approval on every payment.

## The problem

Teams face a bad trade-off when agents need to buy things. Give an agent a broadly capable wallet key and a compromised agent or runtime may spend far beyond the intended task budget. Or require a human to approve every payment and the agent is no longer autonomous. Neither approach works well when several agents need to use the same budget across metered services.

## Who it is for

A team running several AI runtimes that need to purchase data or API services from a shared budget, while keeping spending authority, limits and revocation under one Owner.

## The claim

**Set the rules once; let agents pay.** The Owner funds a PolicyVault and defines an aggregate Owner cap, per-session and per-transaction caps, expiry, service allowlists, revocation and a shared velocity limit. Claude and Codex use separate session keys against the same budget.

A compromised non-Owner off-chain component cannot raise those on-chain limits. A compromised session path can spend no more than that session generation's remaining cap, subject to the stricter per-transaction, velocity, available-vault and aggregate Owner limits. Every successful payment produces an on-chain `Receipt` and token `Transfer` that can be independently checked. The Owner key remains the root authority: its compromise is not contained by this design.

This bounds **fund movement**, not the truth or availability of off-chain data. A `Receipt` proves payment and authorization; it does not prove that the purchased API data was correct.

## Three core values

1. **Spatial composability** — each component depends on declared interfaces and permissions, rather than implicit access to another component's internals.
2. **Transaction recoverability** — when a broadcast acknowledgement is lost, reconcile the original request and transaction; do not create a second payment. This is transaction-level recovery, **not Cordis-style temporal composability**.
3. **Consumer-relative compatibility** — evaluate compatibility from each Consumer's expectations over every dependency edge. This is an evaluation discipline, not a third composability dimension.

## L0–L7 responsibility-layer evidence

L0–L7 name system responsibility layers, **not eight separately proven attack scenarios**. Status below is taken only from [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28). `LIVE` means §14 records live Aevum evidence; `NOT DONE` means the stated threat or behavior was not demonstrated. §14 records no local-only result, so no row is labelled `LOCAL`.

| Layer | Responsibility boundary | Evidence and status from §14 |
|---|---|---|
| **L0 Owner** | Governance and root authority | **LIVE:** Owner revoked Claude and Codex sessions and created Codex generation 3 (O8–O10). **NOT DONE:** Owner-key compromise is outside the containment boundary and was not tested. |
| **L1 Agent** | Claude / Codex intent and use | **LIVE:** all ten demo payments were executed by Claude or Codex. **NOT DONE:** adversarial prompt-injection behavior was not demonstrated. |
| **L2 MCP** | Agent tool interface and recovery calls | **LIVE:** P10 was recovered with `recover_payment` using the original requestId and txHash. **NOT DONE:** the Claude `pay_and_call` refusal in scenario 3 was not captured. |
| **L3 Signer** | Session-key transaction signing | **LIVE:** each successful payment advanced its sender nonce once; P10 has one journal attempt. **NOT DONE:** a direct signer-compromise test was not demonstrated. |
| **L4 Provider** | Quote and resource-delivery gate | **LIVE:** P2–P10 were delivered with H5 settlement evidence marked `agree`. **GAP:** P1 used the stale pre-H5 Provider and was not H5-gated. |
| **L5 RPC / Settlement** | Broadcast and independent settlement observations | **LIVE:** P10's accepted broadcast acknowledgement was dropped and the original transaction was recovered; post-hoc Explorer checks agreed. **GAP:** P10 proxy counters were not retained. |
| **L6 PolicyVault / Contract** | On-chain spending and session enforcement | **LIVE:** shared-budget, velocity and revocation scenarios ran on Aevum. The watcher recorded `VelocityCapExceeded` by chain simulation; P8 succeeded after decay; Codex paid after Claude's revocation. |
| **L7 Indexer / Dashboard** | Read-only monitoring and summaries | **LIVE, WITH GAPS:** the dashboard reported an insufficient baseline. **NOT DONE:** no 3× baseline exception was established (only two baseline receipts); the P9 “Codex continued paying” summary did not appear. |

## Live evidence and limitations

The Aevum demo ran from 2026-11-27 to 2026-11-28. All ten payments and the Owner transactions were checked read-only against the chain. Final state: `ownerSpent = ownerCap = 140,000` raw; vault balance zero; payee balance 140,000 raw. Every successful payment had exactly one `Receipt` and one `Transfer`, and each sender nonce advanced by one.

Three limitations must remain visible in any presentation:

- **P1 was not H5-gated.** Its post-hoc Explorer check agreed, but that does not turn the original delivery into an H5-gated delivery.
- **Scenario 3 did not capture a Claude MCP refusal.** The attempt window passed; the evidence is the watcher’s chain simulation showing `VelocityCapExceeded`, followed by P8 succeeding after decay.
- **P10 proxy counters are missing.** The one-broadcast conclusion is supported by the chain transaction/nonce, the single journal attempt and the recovery record—not by retained proxy statistics.

The dashboard also lacked the 3× baseline exception and the P9 continuation summary; neither is presented as a success.

**Evidence source:** [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28) and [sanitized full-demo evidence](../deployments/evidence/aevum-full-demo-evidence.json).
