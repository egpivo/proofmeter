# Demo script (≈4 minutes)

> Draft for Owner review. **Required:** one successful Codex Desktop payment and one successful Claude Mobile payment on the same vault. Everything else is optional. Claude payment needs PR #45 merged and deployed (pending). Record only what actually happens; never type a request to imitate an agent's decision. No prompt-injection scene: the production Provider has no injection mode, and it isn't required.

## How a payment can be refused (say these accurately)

Checks run in this order. Only the last one sends anything on chain.

| Stage | What refuses | Example `reasonCode` | Is it "the blockchain"? | Consumes a signature fuse? |
|---|---|---|---|---|
| 1. Caller limit | The agent's own `maxAmountRaw` is below the quoted price | `amount_above_caller_limit` | No: a limit the agent set for itself | No |
| 2. On-chain policy preflight | The MCP server **reads** the vault's policy over RPC and finds the payment would break it | `PerTxCapExceeded`, `SessionCapExceeded`, `OwnerCapExceeded`, `SessionRevoked`, `SessionExpired`, `ServiceNotAllowed` | The rule is on chain; the check is an off-chain read of it | No |
| 3. Contract simulation | `eth_call` of the real `PolicyVault.pay` reverts (the contract itself decides). Catches what preflight doesn't model: the **velocity accumulator** and vault balance | `VelocityCapExceeded`, `TokenTransferMismatch`… | Yes: the deployed contract's own code, run without a transaction | No |
| 4. Signature fuse | Claude: the server's persistent per-session count. Codex: the plugin's per-process count | `signature_budget_exhausted` (stage `signing`) | No: an off-chain safety fuse, separate from the on-chain caps | It *is* the fuse |
| — Contract execution | A broadcast `pay()` reverts on chain | (same contract errors) | Yes | Already consumed |

All of stages 1–4 end with `transactionState: not_signed`, no transaction hash, and no on-chain change. **None of them appears in the hosted Dashboard**, because nothing reached the chain and the hosted service keeps no attempt telemetry. Show them in the agent's reply.

## Signature fuses: both hosts have one
Both fuses are checked **after** preflight and simulation, just before signing. So a stage 1–3 refusal never consumes a fuse, and a fuse is consumed **even if the broadcast then fails**.

| Host | Setting (where) | Value for the demo | Scope |
|---|---|---|---|
| Claude (hosted) | `HOSTED_MAX_SIGNATURES` (Worker config; default 50) | 1 (proposed) | Lifetime of the session; survives restarts |
| Codex (local plugin) | `maxSignaturesPerProcess` in the plugin's `session.json` (optional; unset = no limit) | **1: set in the currently installed descriptor** (checked 2026-12-06, read-only) | Per MCP process; resets when Codex Desktop restarts the plugin process |

Consequences:
- **Each host signs once.** After the Codex success, another Codex purchase that passes preflight and simulation is refused `signature_budget_exhausted`, not paid, unless the plugin process has restarted. The same applies to Claude, permanently.
- A failed take burns the fuse. Claude: new session (prepare → createSession → gas → register) and re-record. Codex: restart the plugin process. The on-chain spend from any successful take still counts against the caps.
- Don't rehearse on the recording sessions. Rehearse Claude on a throwaway session, revoke it, then prepare the recording session.
- An on-chain refusal shown **after** a host's success must be at stage 2 or 3: those come before the fuse. If stages 2–3 pass instead (for example the accumulator decayed), the viewer sees the fuse refusal, not an on-chain one. Present it as the off-chain fuse.

## Shared Owner cap and velocity accumulator
Both sessions draw from **one OwnerCap** and **one decaying velocity accumulator** (`acc · 2^(−Δt/halfLife) + amount ≤ velocityCap`). A Codex payment shortly before Claude's reduces Claude's headroom. Set the caps so that the required payments can't be refused by each other.

**Proposal only.** These values are not applied; no live policy change is authorized. If the Owner adopts them, each change is a separate Owner-approved transaction. Until then, plan the demo around the vault's current on-chain values, read with `currentAccumulator`, `ownerSpent`, `getSession`, `velocityCap` and `halfLife`.

Proposed settings (10,000 raw per payment):

| Parameter | Value | Why |
|---|---|---|
| OwnerCap remaining | ≥ 30,000 | Codex + Claude + optional Codex velocity attempt |
| velocityCap | 25,000 | Two payments fit (~20,000); a third within ~25 min doesn't |
| halfLife | 3,600 s | Accumulator decays slowly, so the timing isn't tight |
| Codex perTxCap / sessionCap | 10,000 / 20,000 | Second Codex request passes preflight and reaches simulation |
| Claude perTxCap / sessionCap | 10,000 / 10,000 | One payment; matches the fuse |
| Vault tUSD8 balance | ≥ 30,000 | Simulation must refuse on velocity, not on balance |
| Claude session tQDAY | enough for one `pay()` (~160k gas) | Check on the explorer |

If more than ~25 minutes pass between the Claude success and Scene 4, the accumulator may have decayed enough that simulation passes. With the Codex fuse at 1, the attempt is then refused by the **fuse** (not paid, unless the plugin process restarted). That isn't the on-chain refusal you meant to show. Check `currentAccumulator` right before Scene 4.

## Preconditions (off-camera)
- Vault funded; current on-chain caps checked against the plan; Codex session active (local plugin, fresh plugin process, fuse 1); fresh Claude session registered (hosted, fuse 1, gas funded).
- Dashboard open as Owner; explorer tab on the vault.
- Note `ownerSpent`, both sessions' `spent`, `currentAccumulator`.

## Scene 1 — Setup (30 s)
Dashboard: one vault, one OwnerCap, two sessions labelled **Codex** and **Claude**, each with its own caps.
> "Two AI hosts, one budget I control. Each has its own key and limits, enforced by a contract."

## Scene 2 — Desktop payment: Codex (45 s) — required
Codex Desktop: *"Use ProofMeter to buy the ETH market data and summarize the price."*
Tool call and data → Dashboard Receipt (runtime **Codex**) → explorer transaction.

## Scene 3 — Mobile payment: Claude (60 s) — required
Phone, Claude app, ProofMeter connector: *"Use ProofMeter to buy the BTC market data and summarize it."*
Result on the phone → Dashboard Receipt (runtime **Claude**). Budget bar shows both runtimes on one OwnerCap; the accumulator now includes both payments.
> "Different host, different key, same budget, same rules."

## Scene 4 — The contract says no (45 s) — optional
Codex: *"Buy the ETH market data again."*
Expected: preflight passes (session and OwnerCap have room), and **simulation** reverts `VelocityCapExceeded`: `not_signed`, no tx hash. Simulation runs before the Codex fuse, so this works even though Codex already signed once.
Dashboard: numbers unchanged. Say that refused attempts don't appear in the Dashboard.
> "The contract's shared spending-rate limit, counting both agents, refused it before anything was signed."

Alternative if timing slipped: ask Codex for a purchase above its remaining session cap → `SessionCapExceeded` at **preflight**. Say "checked against the on-chain policy", not "reverted by the contract".

Optional: a second Claude purchase that passes stages 1–3 → `signature_budget_exhausted`. Present it as the off-chain one-signature fuse, not an on-chain limit.

## Scene 5 — Revoke (30 s) — optional
Dashboard → Claude row → **Revoke…** → wallet confirms. Status turns revoked; the hosted key is deleted. Claude then has read tools only; Codex unaffected.

## Close (15 s)
> "Whatever an agent is told, it can't spend past limits I set on chain."

## Fallbacks
- Claude payment not deployed by recording day: Scenes 1, 2, 4, 5 with Codex, and show Claude **read-only** (`get_budget`) on mobile; this was accepted in production on 2026-12-06. State that Claude payment is pending. (A contingency, not the release target.)
- A Claude take fails after signing: the fuse is spent. New session, re-record.
