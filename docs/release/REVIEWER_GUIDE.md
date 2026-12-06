# Reviewer guide: setup and read-only access

ProofMeter lets several AI agents share one budget that you control. Each agent gets its own session key with its own limits. A smart contract (PolicyVault) on QDay Aevum Testnet enforces every limit, and every payment leaves a public on-chain Receipt.

This MVP has two hosts:
- **Codex Desktop** pays locally: its session key stays on the user's computer.
- **Claude Web and Mobile** pay remotely through a connector; its session key is held, sealed, by the backend. *(Read-only access is live; payment is pending deployment: see status below.)*

## Option A — Read-only access (no wallet needed)
1. Send the project Owner the identity you'll sign in with. The Owner adds you as a viewer for one vault.
2. Open the Dashboard at `https://proofmeter.egpivo.dev` and sign in.
3. You see a "read-only" banner. You can view: budget, sessions (runtime, caps, spent, status), Receipts with explorer links, and the timeline of on-chain events.
4. You cannot change anything: every write and approval route returns 403 for viewers.

What the Dashboard does **not** show: blocked or refused payment attempts. They create no transaction, so they are not on chain, and the hosted service doesn't record them. You see refusals in the agent's own reply instead.

## Option B — Verify on chain yourself
Everything shown is checkable without us:
- Explorer: `https://explorer-test.qday.info/` — look up the vault address and each Receipt transaction.
- RPC: `https://rpc-test.qday.info` (chain 44005). For example, `PolicyVault.getSession(address)`, `ownerSpent()`, `currentAccumulator()`.
- Contract addresses: `deployments/aevum-testnet.json`.

## Option C — Run it locally (no testnet funds)
Node ≥ 22.13, pnpm 10, Foundry:
```bash
(cd contracts && forge build && forge test)
pnpm install && pnpm build && pnpm test
pnpm --filter @proofmeter/integration-tests demo:local
```
See the main README for running the Provider, indexer and Dashboard against local Anvil.

## What is verified and what is pending
| | Status |
|---|---|
| Contracts and on-chain limits | Live on Aevum; tested (fuzz and invariants) |
| Codex Desktop payment | Live, on the earlier single-vault deployment |
| Claude Web/Mobile read-only connector | Accepted in production (2026-12-06) |
| Claude Web/Mobile payment | Pending (implemented and tested locally, not yet deployed) |
| Independent Claude and Codex sessions on one vault | Pending, with the above |
| Prompt-injection refusal by a live LLM | Not demonstrated. In the live run the agent ignored the injected instruction. The on-chain refusal is shown only in local tests |

Security model and limitations: README "Security model" and `docs/KNOWN_LIMITATIONS.md`. A Receipt proves payment and authorization, not that the data delivered was correct.
