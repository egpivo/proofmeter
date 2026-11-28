# ProofMeter

**Set rules once. Let agents pay.**

ProofMeter lets a team give Claude, Codex and other AI runtimes separate session authority to spend from one Owner-controlled data budget—without human approval for every payment.

## Problem and audience

Today, teams face a trade-off: give an agent a powerful wallet key and risk spending beyond the task budget, or approve every payment manually and lose autonomy. ProofMeter is for teams whose agents need to buy metered data or API services from a shared budget.

## Claim

The Owner sets an aggregate cap, per-session and per-transaction limits, expiry, service allowlists, revocation and a shared velocity limit in PolicyVault. Each runtime uses its own session key.

A compromised non-Owner off-chain component cannot raise the on-chain limits. A compromised session path can spend at most that session generation's remaining cap, further bounded by the transaction, velocity, vault-balance and aggregate Owner limits. Each successful payment emits an on-chain `Receipt` and token `Transfer`. The Owner key is the root authority; its compromise is not contained.

This bounds fund movement, not off-chain data truth or availability. A `Receipt` proves payment and authorization, not data correctness.

## Three core values

- **Spatial composability:** components use declared interfaces and permissions.
- **Transaction recoverability:** reconcile an ambiguous broadcast against the original request and transaction; never pay again. This is not Cordis-style temporal composability.
- **Consumer-relative compatibility:** evaluate each dependency edge from the Consumer's expectations. This is an evaluation discipline, not a third dimension.

## L0–L7 responsibility-layer evidence

L0–L7 are system responsibility layers, **not eight separately proven attack scenarios**. Status below comes only from [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28).

| Layer | Evidence / limitation in §14 | Status |
|---|---|---|
| **L0 Owner** | O8–O10 revocation and renewal live; Owner-key compromise not tested. | LIVE / NOT DONE |
| **L1 Agent** | P1–P10 live across Claude and Codex; adversarial prompt injection not demonstrated. | LIVE / NOT DONE |
| **L2 MCP** | P10 recovered with `recover_payment`; Claude refusal not captured. | LIVE / GAP |
| **L3 Signer** | One nonce advance per payment; one P10 journal attempt; signer compromise not tested. | LIVE / NOT DONE |
| **L4 Provider** | P2–P10 H5 evidence `agree`; P1 was not H5-gated. | LIVE / GAP |
| **L5 RPC / Settlement** | P10 lost-ack recovery live; proxy counters missing. | LIVE / GAP |
| **L6 PolicyVault** | Shared budget, velocity burst/decay and revocation live; watcher simulation showed `VelocityCapExceeded`. | LIVE |
| **L7 Dashboard** | Insufficient baseline observed; no 3× exception or P9 continuation summary. | LIVE / GAP |

**Status key:** LIVE = observed on Aevum; GAP / NOT DONE = not demonstrated or an explicit limitation. §14 records no local-only result, so none is labelled LOCAL.

## Evidence and limits

The 2026-11-27–28 Aevum demo executed ten payments. Final state: `ownerSpent = ownerCap = 140,000` raw; vault 0; payee 140,000 raw. Every payment had exactly one `Receipt` and one `Transfer`; each sender nonce advanced once.

Keep three gaps visible: **P1** was not H5-gated (its post-hoc Explorer check agreed); **scenario 3** has no captured Claude MCP refusal, only a watcher chain simulation followed by P8 succeeding after decay; **P10** proxy counters are missing, so the one-broadcast conclusion rests on chain facts, one journal attempt and the recovery record. The dashboard also lacked the 3× baseline exception and P9 continuation summary.

**Evidence:** [AEVUM_FULL_DEMO_PLAN §14](AEVUM_FULL_DEMO_PLAN.md#14-full-demo-results-executed-2026-11-27-to-2026-11-28) · [sanitized full-demo evidence](../deployments/evidence/aevum-full-demo-evidence.json).
