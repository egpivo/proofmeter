# ProofMeter

**Set rules once. Let agents pay.**

ProofMeter lets a team give multiple AI runtimes—such as Claude and Codex—separate session authority to spend from one Owner-controlled data budget. The Owner sets the rules once; agents can then purchase metered data and API services without human approval for every payment.

## Problem and audience

Teams face a trade-off: give an agent a broadly capable wallet key and risk spending beyond the task budget, or require human approval for every payment and lose autonomy. ProofMeter is for teams running several AI agents that need to buy services from a shared budget while the Owner retains control of limits and revocation.

## Claim

The Owner funds a PolicyVault and sets an aggregate Owner cap, per-session and per-transaction caps, expiry, service allowlists, revocation and a shared velocity limit. Claude and Codex use separate session keys against the same budget.

A compromised non-Owner off-chain component cannot raise the on-chain limits. A compromised session path can spend at most that session generation's remaining cap, subject to stricter transaction, velocity, vault-balance and aggregate Owner limits. Each successful payment emits an on-chain `Receipt` and token `Transfer`. The Owner key is the root authority; its compromise is not contained.

This bounds fund movement, not off-chain data truth or availability. A `Receipt` proves payment and authorization, not that the purchased data was correct.

## Three core values

- **Spatial composability:** components rely on declared interfaces and permissions.
- **Transaction recoverability:** an ambiguous broadcast is reconciled against the original request and transaction; it does not trigger a second payment. This is transaction-level recovery, **not Cordis-style temporal composability**.
- **Consumer-relative compatibility:** evaluate each dependency edge from the Consumer's expectations. This is an evaluation discipline, not a third composability dimension.

## L0–L7 responsibility-layer evidence

L0–L7 are **system responsibility layers, not eight separately proven attack scenarios**. Status is based only on [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28).

| Layer | Live evidence / gap from §14 | Status |
|---|---|---|
| **L0 Owner / Governance** | O8–O10 session revocation and renewal executed. Owner-key compromise was not tested and is outside the containment boundary. | LIVE / NOT DONE |
| **L1 Agent** | P1–P10 executed across Claude and Codex. Adversarial prompt-injection behavior was not demonstrated. | LIVE / NOT DONE |
| **L2 MCP** | P10 recovered through `recover_payment`. Claude's scenario-3 `pay_and_call` refusal was not captured. | LIVE / NOT DONE |
| **L3 Signer** | Each payment advanced its sender nonce once; P10 had one journal attempt. Direct signer compromise was not demonstrated. | LIVE / NOT DONE |
| **L4 Provider** | P2–P10 delivered with H5 evidence `agree`. P1 used the stale pre-H5 Provider and was not H5-gated. | LIVE / GAP |
| **L5 RPC / Settlement** | P10's lost acknowledgement was recovered against the original transaction. Proxy counters were not retained. | LIVE / GAP |
| **L6 PolicyVault / Contract** | Shared budget, velocity burst/decay and revocation scenarios executed on Aevum; watcher simulation showed `VelocityCapExceeded`. | LIVE |
| **L7 Indexer / Dashboard** | Dashboard showed insufficient baseline; no 3× exception or P9 continuation summary appeared. | LIVE / GAP |

**Status key:** LIVE = observed in the Aevum demo; GAP / NOT DONE = not demonstrated or an explicit limitation. §14 records no local-only result, so no layer is labelled LOCAL.

## Evidence and limitations

The 2026-11-27–28 Aevum demo executed ten payments. Final state: `ownerSpent = ownerCap = 140,000` raw; vault 0; payee 140,000 raw. Every payment had exactly one `Receipt` and one `Transfer`; each sender nonce advanced once.

Keep these gaps visible:
- **P1:** not H5-gated; its post-hoc Explorer check agreed, but the original delivery was not H5-gated.
- **Scenario 3:** no captured Claude MCP refusal; the evidence is the watcher’s chain simulation reverting with `VelocityCapExceeded`, followed by P8 succeeding after decay.
- **P10:** proxy counters are missing. The one-broadcast conclusion rests on chain facts, one journal attempt and the recovery record.
- **Dashboard:** the 3× baseline exception and P9 continuation summary did not appear.

**Evidence:** [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28) · [sanitized full-demo evidence](../deployments/evidence/aevum-full-demo-evidence.json).
