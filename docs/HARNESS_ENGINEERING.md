# Harness Engineering

**Status:** Required live-Aevum integration phase. This is a target specification, not a claim that the controls below are already implemented or live-verified.

ProofMeter is not only a payment contract plus an Agent interface. It needs a **harness around untrusted Agent intent and unreliable execution infrastructure**. The harness constrains what can be signed, controls transaction state transitions, independently verifies settlement, gates resource delivery, contains failures, and preserves evidence about disagreements.

The governing rule is:

> An Agent may request an action and report what it believes happened. It cannot authorize its own payment, prove its own settlement, or declare its own delivery successful.

No Solidity changes are in scope. Every Owner transaction—including funding, token approval/deposit, cap or velocity changes, session creation/revocation, Attestor configuration, and approval of a live payment—requires separate explicit Owner approval. This document does not authorize any transaction.

## 1. Current baseline and required gaps

### Implementation status

| Item | Scope | Status |
|---|---|---|
| H1 | Structured outcome envelope (`proofmeter.outcome/v1`), stable reason codes, retryability | Implemented, locally validated (PR #14, merged) |
| H2 | Identity and signing boundary (§2): fresh pre-sign chain check, pinned vault, deployment identity, signer identity | Implemented, locally validated and independently reviewed; merged (#16) |
| H3 | Durable payment journal: tx hash, nonce, quote binding persisted before broadcast | Implemented, locally validated (PR #14) |
| H4 | No-double-pay reconciliation by tx hash, requestId, Receipt and nonce evidence | Implemented, locally validated (PR #14) |
| H5 | Provider RPC-versus-explorer cross-verification gate (§5) | Implemented and locally validated (#20); historical M1 corroborated (read-only); no live H5-gated delivery yet |
| H6 | Disagreement ledger and the RPC-timeout fault-injection demo (§7, §10) | Implemented and locally validated (#22); the live Aevum recovery (scenario 5) is prepared, not executed |
| Compat M1/M2 | Component manifest and Impact engine | Implemented and merged (PR #15) |
| Compat M3 | Execution-evidence Replay | Pending |

**Milestone order (revised 2026-11-25).** H2 → read-only Aevum preflight → Owner-approved setup → **first limited live Claude purchase** (M1, passed 2026-11-27) → H5/H6 → full five-scenario demo.
- H5/H6 are not prerequisites for that one limited purchase, but they remain required for the full demo and for closing #13.
- The first purchase still keeps the existing Provider on-chain RPC verification, the Agent's independent verification and the delivery-integrity checks.
- Without H5 the first purchase is verified through the configured RPC only; it has no explorer corroboration.
- **M1 result (2026-11-27): PASS.** One 10,000-raw payment, tx `0xc50573fd…4ee9`, block 4,220,308. All Provider, Agent and script receipt checks passed, through RPC only. It was driven by the scripted MCP client (`scripts/claude-purchase.ts`), not by Claude Code. Exercised live on the normal path: the H1 outcome envelope, the H3 payment journal (the intent was recorded before broadcast and settled by receipt), and the H2 signing boundary. **H4 timeout recovery was not exercised live:** no broadcast acknowledgement was lost, so reconciling an ambiguous outcome without a resend is verified only on local Anvil. Two attempts failed closed before signing: the keystore file permissions, then a wrong password file. H5/H6 were not exercised. See [AEVUM_LIVE_MILESTONE1 §6](AEVUM_LIVE_MILESTONE1.md).
- **H6 (#22, merged).** With H6, **H1–H6 are implemented and locally validated**. Live H5 delivery and live H6 recovery on Aevum are still pending.
  - **Ledger:** a separate, versioned, append-only SQLite ledger (`proofmeter.disagreement/v1`). It refuses to open a path that aliases a payment journal, audit, quote or telemetry database (by path, symlink or contents). UPDATE and DELETE are refused by triggers. This is **not tamper-proof**: anyone with write access to the file can drop the triggers. Status is derived from appended resolutions, and a resolution never authorizes a payment.
  - **Classification at the recording site:** `safeRecord` writes only confirmed conflicting observations:
    - `rpc_vs_explorer`: an H5 `explorer_mismatch` or block identity mismatch, with field-level RPC and explorer values;
    - `agent_claim_vs_chain`: a claim the chain contradicts. The claimant is recorded as an unauthenticated HTTP client, never as the transaction's sender;
    - `provider_vs_chain`: the Provider says the chain shows no valid payment while the Agent's own read verified it, or the Provider's audit differs from the Agent's evidence, with concrete expected and observed values.
  - **Not written:** legitimate H5 withholding, malformed or misconfigured evidence, unavailable or pending evidence, ambiguous broadcasts and policy denials.
  - **Write failures:** observable (stderr, and `ledgerWriteFailures` on Provider `/health`) but never change a decision.
  - **Restart recovery:**
    - MCP startup reconciliation, and calls for other resources, never claim a recovered payment.
    - The recovery-only MCP tool `recover_payment {requestId, txHash}` returns the original payment's result and never quotes, signs or broadcasts, including after delivery, when it replays the stored result.
    - Broadcast uses a dedicated transport with `retryCount: 0`.
    - The fault proxy drops an acknowledgement only after the upstream accepted the send.
    - Tested through the real stdio MCP server on Anvil.
  - **Aevum procedure:** DEMO_RUNBOOK B.5 (prepared, not executed).
- **H5 (#20, merged).** Before `markDelivered`, the Provider cross-checks the RPC-verified payment against the pinned Blockscout explorer (`packages/shared/src/explorer.ts`, `settlement.ts`).
  - **What it compares:** transaction hash, status, sender and destination; block number **and** block hash; log count and identity; every `Receipt` field, decoded with the local ABI, plus its emitter and log index; the `Transfer` log; and the explorer's token-transfer index.
  - **Outcomes:**
    - `agree` delivers, after an RPC recheck that the receipt is still in the same block.
    - `pending` covers 404, lag, 5xx, 429, timeouts and incomplete pagination. The Provider answers 402 `settlement_evidence_pending` and the quote stays issued. The Agent keeps the row `rpc_verified` with the same requestId and txHash, and never pays again.
    - `disagree` covers mismatches, malformed evidence, 422 and redirects. The Provider answers 409 and the Agent holds the payment in `reconciliation_required`.
  - **Aevum:** the Provider refuses to start without an explorer, so there is no RPC-only fallback.
  - **Audit:** a new optional `settlementEvidence` field records the explorer's chain identity as `not_independently_verified`. It states that agreement is corroboration between two observers, not consensus.
  - **History:** M1's audit stays RPC-only; a read-only re-check of M1 agrees (`h5:m1-check`).
- **Preflight readiness** now mirrors `PolicyVault.pay` checks 1–13 (`tests/integration/src/payment-readiness.ts`). It must agree with a simulated `pay` (`readiness_matches_simulation`). Before this fix, an exhausted session was reported as `canPayNow: true`.

### Baseline before the harness work

PR #12 already provides useful foundations:

- A least-privilege keystore session signer restricted to tier-0 PolicyVault.pay, a configured chain/vault, amount ceiling, fee ceiling, and no Owner key.
- An initial RPC chain check, quote validation, session/policy preflight, exact-call simulation, and a post-broadcast receipt wait in the MCP agent.
- Provider-side on-chain verifyPayment checks, requestId/transaction idempotency, a persisted quote/delivery store, audit JSON, and structured payment-attempt telemetry.
- A second Agent-side verification of the Provider's audit before returning the resource to the Agent.

The following were the gaps in the PR #12 baseline. Item 2 is closed by H3/H4, item 1 by H2 once it lands, and items 3–5 remain open as H5/H6:

1. The signer checks the transaction's configured chain ID and destination, but it does not freshly query live chain identity at the exact signing boundary for every signature.
2. A send/wait timeout does not yet have a durable broadcast-unknown reconciliation state that proves whether the payment landed before any retry.
3. Provider settlement verification currently uses the configured RPC. RPC-versus-explorer cross-verification is not yet implemented.
4. Existing payment-attempt telemetry is not yet a field-level disagreement ledger.
5. The demo does not yet inject a broadcast-acknowledgement timeout after the upstream RPC has accepted a transaction.

## 2. Identity and signing boundary

Immediately before every live transaction signature:

- Query the live RPC and require eth_chainId == 44005.
- Require the transaction's EIP-155 chainId == 44005.
- Require to to equal the exact Owner-approved PolicyVault address from the verified Aevum deployment record. Never take the signing destination from an Agent, MCP argument, or untrusted payment requirement.
- Require the signer address to equal the configured session address and never the Owner/funding address.
- Preserve the existing transaction allowlist: tier-0 PolicyVault.pay only, zero native value, legacy/type-0 transaction where required, bounded token amount and fee, no approvals, deposits, arbitrary calls, native transfers, message signing, or typed-data signing.
- Fail closed if the live chain check, vault identity check, code/preflight identity, or signer identity cannot be established. A stale cached result is not a substitute for the pre-sign check.

The existing signer-side calldata and destination checks remain useful defense in depth; they do not replace a fresh live-chain check immediately before signing.

## 3. Policy and intent admission

Treat the Provider's HTTP 402 payment requirement as untrusted input. Before signing, the MCP harness independently validates:

- chain ID, token address/decimals, PolicyVault address, service ID, service version, payee, amount, requestId, and exact PolicyVault.pay method;
- live registry price/payee/version/active state;
- session generation, expiry, revocation, allowlist, perTxCap, remaining sessionCap, remaining ownerCap, vault balance, and requestId unused state;
- exact calldata simulation and fee ceiling.

A policy or simulation refusal must be returned as a structured denial, not as a generic transport error or success-shaped MCP result.

## 4. Transaction lifecycle and no-double-pay recovery

Use a durable transaction state machine:

**quoted → validated → simulated → signed → broadcast_unknown → pending → confirmed → rpc_verified → cross_verified → delivered**

Terminal or holding states include **rejected**, **reverted**, and **reconciliation_required**.

Sign the exact transaction locally before broadcast, derive its transaction hash from the serialized signed transaction, and persist the hash, nonce, requestId, calldata/quote binding, sender/session, chain ID, vault, and state transition before invoking eth_sendRawTransaction. The journal must survive MCP/provider process restarts and must not contain private keys or passwords. If automatic same-transaction rebroadcast across restarts is required, retain the signed raw transaction in a restricted mode-600 journal; it is a bearer authorization and must never be logged. If the raw transaction is not retained, an ambiguous transaction remains pending for reconciliation rather than being replaced by a newly signed payment.

After broadcast, wait for the configured confirmation policy. If the send acknowledgement or receipt wait times out:

1. Do **not** create a new quote or requestId, and do not sign a second payment.
2. Query the locally precomputed transaction hash on the configured RPC and a second read source where available.
3. Query PolicyVault.isRequestIdUsed(requestId) and search for the matching Receipt from the exact vault.
4. If a successful transaction and matching Receipt are found, continue through Provider verification; do not send another payment.
5. If the requestId is used but the Receipt or transaction evidence is incomplete or inconsistent, hold in reconciliation_required; do not retry or deliver.
6. If the result remains ambiguous, remain pending and keep reconciling. One RPC's missing response, missing transaction lookup, or missing explorer index is not proof that the payment failed.
7. Retry only after the previous transaction is proven reverted or definitively not accepted under a documented reconciliation rule. Reuse the same quote/requestId. If rebroadcasting, rebroadcast only the exact same signed raw transaction (same locally precomputed hash and nonce); never create a second payment with a fresh requestId to recover an uncertain first attempt.

Safety takes precedence over liveness: an unresolved transaction may remain pending for operator review. The harness must never turn uncertainty into a second debit.

## 5. Provider-owned verification and delivery gate

The Provider—not the Agent or MCP server—owns the final settlement decision.

- Verify the transaction and matching PolicyVault Receipt from chain data before serving the resource.
- Cross-check the transaction and Receipt through both the configured RPC and the Aevum explorer API. Compare chain, transaction hash/status, block number/hash, PolicyVault destination, Receipt address and fields, and the matching tUSD8 Transfer.
- Deliver only after both sources agree and the existing quote binding, requestId idempotency, Receipt, and Transfer checks pass.
- If the explorer is behind, unavailable, or disagrees with RPC, withhold delivery and return a structured pending/reconciliation response. Retry read-only verification; do not label an indexing delay as a failed payment.
- Never trust an Agent/MCP claim, supplied audit, or transaction hash by itself. The transaction hash is a lookup key, not proof.
- Keep the Agent's independent post-delivery verification as a second check. If Agent, Provider, RPC, and explorer claims disagree, record the disagreement and fail closed.

Explorer corroboration is an operational cross-check, not an independent consensus protocol. It can be stale, unavailable, misconfigured, or wrong.

## 6. Structured denial and retry contract

Every blocked, failed, or pending action should return a stable machine-readable envelope, for example:

~~~json
{
  "status": "blocked",
  "reasonCode": "VelocityCapExceeded",
  "stage": "simulation",
  "retryable": true,
  "estimatedRetryAfterSec": 60,
  "requestId": "0x...",
  "transactionState": "not_broadcast"
}
~~~

Fields are conditional:

- reasonCode and stage are stable enums suitable for programmatic handling.
- retryable is false for permanent policy denials such as revoked/expired session, disallowed service, or exhausted lifetime cap.
- estimatedRetryAfterSec / retryAt is present only when a meaningful estimate exists, such as velocity decay. It is a derived estimate, not a guarantee.
- For ambiguous broadcast state, return pending / reconciliation_required, the original requestId and txHash if known, and explicitly say **do not submit another payment**.

The MCP tool must preserve this structure for the Agent. It must not turn a denial into a prose-only error or infer that a timeout means no payment occurred.

## 7. Disagreement ledger: future evolution set, not a learning loop

Keep a separate, versioned record for material disagreements, including:

- rpc_vs_explorer
- agent_claim_vs_chain
- provider_vs_chain
- guardian_vote_split (reserved for the optional future Guardian phase)

Minimum fields: schema version, disagreement ID/type, correlation ID, requestId, txHash, chain ID, vault, observation time, source identities, field-level expected/observed values, evidence references, and resolution status/time.

Preserve source provenance. Do not rewrite disagreements as on-chain facts. Do not store private keys, passwords, or unrestricted prompts/secrets.

This dataset is an audit and **future research/evolution set only**. It is not used for online learning, model fine-tuning, adaptive policy, automated punishment, or a self-improvement loop in this phase.

## 8. Failure containment: bounded damage, not BFT

Assuming the deployed PolicyVault and token behave as reviewed:

**single successful payment ≤ min(perTxCap, sessionRemaining, ownerRemaining, currentVelocityHeadroom(appliedTier))**

The actual transfer is additionally limited by the available vault balance.

- Cumulative loss through one session is bounded by its remaining session cap and the remaining Owner cap.
- Aggregate loss across all sessions is bounded by the remaining Owner cap.
- The velocity cap limits spend over a decaying time window; it is **not** a lifetime loss cap.
- A compromised Agent or MCP process may misuse its session authority, but cannot exceed the on-chain session/Owner/payment/velocity limits.
- A compromised RPC can cause denial or misleading observations; the pre-sign chain guard and RPC/explorer comparison reduce this risk but do not create BFT.
- The Attestor has no fund-moving role. If compromised, it may select a higher configured tier, but the Owner/session/payment caps remain in force.
- The Provider can withhold or misstate off-chain resource data. A Receipt proves payment and authorization, not API data correctness.
- A process running under the same OS user may still have access to files available to that user; the signer does not create an OS-level sandbox.

This is a **bounded-damage design**, not Byzantine fault tolerance. It does not claim safety if the contract itself is compromised, Owner policy is changed, or all corroborating infrastructure colludes.

## 9. Guardian v1 shared failure domain

If the optional 2-of-3 Guardian stretch is later implemented, Security, Financial Risk, and Task Intent are three role-specific evaluations, preferably using different model providers and distinct evidence/context. In v1, however, all three evaluations are orchestrated by **one Attestor process** and share its host, deployment, control plane, and signing authority.

Different model providers do not make independent failure domains. A compromised Attestor process can bypass the 2-of-3 check and issue a higher-tier EIP-712 attestation. The quorum is a policy gate, not BFT. Separate Guardian services, keys, and hosts are a later hardening step, not part of the first version.

## 10. Fault injection and demo acceptance

Run destructive and fault-injection tests against local Anvil by default:

- wrong chain ID and wrong PolicyVault destination before signing;
- pre-sign RPC unavailable;
- broadcast acknowledgement dropped **after** the upstream RPC accepted the signed transaction;
- delayed transaction receipt and delayed explorer indexing;
- RPC/explorer field mismatch;
- duplicate/replayed requestId and transaction hash;
- Provider timeout and MCP/provider restart while payment state is unresolved;
- Guardian split/unavailable cases only if the later optional Guardian phase is started.

The required demo adds one RPC-timeout recovery scenario to the four existing functional scenarios. Inject a timeout after Anvil/Aevum's upstream RPC has accepted the transaction. Show the harness reconcile the original requestId/transaction and recover without a second payment.

Assertions: exactly one successful PolicyVault Receipt, exactly one matching tUSD8 Transfer, exactly one ownerSpent increment, one Provider delivery, no new requestId, and a structured recovery/disagreement record. If the evidence remains ambiguous or sources disagree, show that the Provider withholds delivery.

Any live Aevum payment used in a demo requires separate explicit Owner approval. The fault injector must never run Owner transactions or change contract policy.

## 11. Owner approval boundary

This harness phase does not authorize any Owner action. The following always require separate explicit Owner approval: token funding, approve, deposit, setOwnerCap, setVelocity, setTierVelocityCap, setMaxTier, setAttestor, createSession, revokeSession, and each live payment that the Owner has not already explicitly approved.
