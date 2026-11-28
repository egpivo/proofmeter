# ProofMeter — 3-minute video script

**Target runtime:** 3:00  
**Format:** screen capture, simple motion graphics and voice-over. No slides.  
**Evidence cut:** Aevum Full Demo, 2026-11-27 to 2026-11-28. Demo claims follow `AEVUM_FULL_DEMO_PLAN.md §14`.

| Time | Scene / visuals | Voice-over |
|---|---|---|
| **0:00–0:20** | **The trade-off.** Split screen: an agent holding a powerful wallet key; a human approval prompt interrupting each purchase. Cut to ProofMeter. | “When an AI agent needs to buy data, a team often chooses between a powerful wallet key—with spending exposure beyond the task—or human approval for every payment. One is risky; the other breaks autonomy.” |
| **0:20–0:42** | **Who and what.** Show one Owner-controlled budget connected to separate Claude and Codex session identities. | “ProofMeter is for teams running several AI agents. Claude and Codex each use a separate session key, while drawing from one Owner-controlled data budget. The Owner sets policy once; agents can purchase metered services.” |
| **0:42–1:05** | **On-chain boundary.** Highlight Owner cap, session and transaction limits, expiry, allowlist, revocation and shared velocity limit in PolicyVault. | “PolicyVault enforces an aggregate Owner cap, session and transaction limits, expiry, service allowlists, revocation and a shared velocity limit on-chain. A compromised session path cannot spend beyond its remaining session cap or the stricter aggregate limits. The Owner key remains the trust root; its compromise is not contained.” |
| **1:05–1:28** | **Live shared-budget demo.** Show P1–P10, then O8 revoking Claude, O10 creating Codex generation 3, and P9. Show the Receipt and Transfer logs. | “On QDay Aevum Testnet, we executed ten payments across Claude and Codex. After the Owner revoked Claude and renewed Codex under a new generation, Codex paid successfully. Every successful payment emitted one Receipt and one token Transfer.” |
| **1:28–1:52** | **Velocity limit.** Show P5–P7 with 18-second and 14-second gaps; display the accumulator at about 27,062 raw. Show the watcher’s `VelocityCapExceeded` simulation result, then P8 after decay. | “Three Codex payments arrived 18 and 14 seconds apart. The accumulator reached about 27,062 raw. The watcher recorded a chain simulation reverting with `VelocityCapExceeded`; after decay, Claude’s P8 payment succeeded. We did not capture Claude’s MCP refusal.” |
| **1:52–2:18** | **Lost-acknowledgement recovery.** Animate P10: upstream accepts → acknowledgement disappears → journal records `broadcast_unknown` → restart → `recover_payment` uses the original requestId and txHash. Show the single Receipt and Transfer. | “For P10, we dropped the acknowledgement after the upstream accepted the transaction. The journal marked the outcome ambiguous. After restart, `recover_payment` used the original requestId and transaction hash. The chain shows one transaction, one Receipt, one Transfer and one nonce advance. Proxy counters were not retained.” |
| **2:18–2:42** | **Three core values.** Show Spatial Composability, Transaction Recoverability and Consumer-Relative Compatibility. Highlight one dependency edge and its Consumer. | “Three values guide the design. Spatial composability: explicit interfaces and permissions. Transaction recoverability: reconcile the original payment, never issue another. Consumer-relative compatibility: evaluate every dependency edge from the Consumer’s expectations. It is not a third dimension or Cordis-style temporal composability.” |
| **2:42–3:00** | **Limits and close.** Show three caveats: P1 not H5-gated; Claude refusal not captured; P10 proxy counters missing. End on the ProofMeter name and tagline. | “We keep the limits visible: P1 was not H5-gated; the Claude refusal was not captured; P10 proxy counters are missing. A Receipt proves payment and authorization, not data truth. ProofMeter lets agents pay within Owner-defined on-chain bounds—with verifiable payment evidence.” |

## Production notes

- Use actual Aevum transaction records and Explorer views for P1–P10. Do not fabricate UI states or animate a denial that was not captured.
- For scenario 3, label the evidence **“watcher chain simulation: VelocityCapExceeded”**, not “Claude was blocked by MCP.”
- For P10, show the original requestId and txHash through recovery. Do not display invented proxy counters or imply they were retained.
- Distinguish P1's post-hoc Explorer agreement from an H5-gated delivery. P1's original delivery was not H5-gated.
- Keep the Owner key as the explicit trust root. Do not claim that every possible compromise is harmless; session spending is bounded by the on-chain limits.
- End with: **“Set rules once. Let agents pay.”**
