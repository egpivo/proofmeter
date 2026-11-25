# Demo Runbook: Owner Dashboard, velocity, and harness resilience

Everything in Part A runs on **local Anvil only**. Part B is a **proposal** for Aevum Testnet. Nothing in Part B has been executed, and each Owner action there needs its own explicit approval.

## Part A: local Anvil (reproducible)

Prerequisites: Node ≥ 22.13, pnpm 10, and Foundry (`anvil`, plus `forge build` in `contracts/`).

```bash
(cd contracts && forge build) && pnpm install && pnpm build
```

### A.1 Start the scenario (terminal 1)
```bash
pnpm --filter @proofmeter/integration-tests demo:velocity           # real clock: ~10 min to the rate spike
pnpm --filter @proofmeter/integration-tests demo:velocity -- --fast # anvil time warps: seconds
```
This starts anvil on :8545 and deploys the scenario configuration. It serves the Provider API on :8402 and writes `.proofmeter/local-network.json`, `.proofmeter/local-labels.json` and telemetry to `.proofmeter/ops.sqlite`. Claude and Codex sign as anvil's unlocked dev accounts #1 and #2, so the process holds no session key material. The Owner is an ephemeral in-memory key used only for the scripted Owner actions.

| Parameter | Value (raw, 6 dp) |
|---|---|
| price | 10,000 |
| ownerCap | 120,000 |
| velocity cap (tier 0) | 30,000 |
| half-life | 120 s |
| deposit | 100,000 |
| perTxCap | 10,000 |
| sessionCap | 60,000 |

### A.2 Ops API with the demo summary profile (terminal 2)
```bash
PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json OPS_DB=$PWD/.proofmeter/ops.sqlite \
PROOFMETER_SESSION_LABELS="$(cat .proofmeter/local-labels.json)" PROOFMETER_SUMMARY_PROFILE=demo \
POLL_SECONDS=2 node packages/ops-indexer/dist/main.js
# with --fast, also set PROOFMETER_CLOCK=chain (anvil's clock runs ahead of wall time)
```
`PROOFMETER_SUMMARY_PROFILE=demo` uses a 300 s window and a 900 s baseline, needs ≥ 3 baseline receipts, and raises a spike at ≥ 3×. Without it the production defaults apply: 600 s window, 3,600 s baseline.

### A.3 Dashboard (terminal 3)
```bash
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev   # http://localhost:5173
```

### A.4 What to show

| Time (real clock) | Event | Dashboard |
|---|---|---|
| 0:00 | Claude pays; Codex baseline #1 | Budget bar: two segments. Both runtimes "Insufficient baseline" |
| 2:00, 4:00 | Codex baseline #2, #3 | Codex now has 3 baseline receipts |
| 9:00–10:00 | Codex bursts 3 payments, 30 s apart | Exception: **"Codex spent 3x its baseline rate in 5 minutes."** |
| ~10:00 | Claude is blocked by `VelocityCapExceeded`, because the accumulator is shared Owner-wide | **Velocity block turns red** with amount and reason (off-chain observed attempt). Timeline: blocked entry linking to the vault, "No transaction broadcast — off-chain simulation". The MCP result carries `estimatedRetryAfterSec` (≈ 60 s) |
| +≈ 60 s | Claude retries | Gauge clears. Timeline: "Claude retry succeeded after velocity recovery". The blocked entry stays |
| then | Owner revokes Claude; Owner renews Codex (generation 2) | Two on-chain revocations in the timeline |
| +≈ 70 s | Codex pays again | "Codex continued paying after Claude was revoked". The Codex segment spans 2 generations; the bar reconciles with `ownerSpent` |

Later receipts can move the rate summary past 3× (for example "4x" at the very end). The 3× assertion is made at the spike, in `tests/integration/test/velocity-scenario.test.ts`.

### A.5 Owner revoke from the dashboard
Import the ephemeral Owner into a browser wallet **only for a local anvil test**. Alternatively, run the scenario with your own anvil account as Owner. The dashboard enforces all of: an injected wallet, chain 31337, connected account equal to `PolicyVault.owner()`, and explicit confirmation. Never import a key that holds real assets.

### A.6 Required harness fault-injection demo (local Anvil)

This scenario is a **required implementation gate** (H6), not yet part of the current baseline. It must be completed before the full live demo; it is not a prerequisite for the first limited live purchase.

Place a fault-injection JSON-RPC proxy between the MCP signer and Anvil. Configure it to:
1. Forward the signed payment transaction to Anvil.
2. Wait until Anvil accepts the broadcast.
3. Drop the JSON-RPC acknowledgement or return a simulated transport timeout to the MCP process.

The harness must then:
- derive and persist the transaction hash from the locally signed raw transaction before broadcast, and keep the original requestId and payment intent in a durable pending/broadcast-unknown state;
- never replace the signed transaction with a new nonce/hash while its outcome is ambiguous; if rebroadcasting, use the exact same signed bytes;
- query the original transaction hash, sender nonce/pending state, PolicyVault.isRequestIdUsed(requestId), and the matching Receipt;
- recover the already accepted payment and continue to Provider verification without creating a new quote, requestId, or second payment;
- require RPC and explorer evidence to agree before Provider delivery; if the explorer is delayed, show pending/reconciliation rather than a false failure or duplicate payment;
- record a structured disagreement/recovery event with source provenance.

**What the demo must show:** the transaction is mined, the response is lost, the harness recovers it from the receipt, and **nothing is resent**.

Recovery from a *reverted* payment waits for finality; on Aevum that may take about 75 minutes (the `finalized` tag lagged by ≈ 4,470 blocks on 2026-11-25).

**Pass assertions:** exactly one successful PolicyVault Receipt, exactly one matching tUSD8 Transfer, ownerSpent increases by exactly one payment amount, Provider delivers exactly once, and no second transaction/requestId is created. Also test that an unresolved or mismatched result is not delivered.

Use only local Anvil and ephemeral accounts for fault injection. The equivalent live Aevum demonstration requires separate explicit Owner approval for that payment; the proxy must never execute Owner transactions or modify contract policy.

See [HARNESS_ENGINEERING.md](HARNESS_ENGINEERING.md).

## Part B: proposed Aevum Testnet configuration (not executed)

### Current live state
The existing deployment (vault `0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`) after the smoke test:

| Item | Value |
|---|---|
| `ownerCap` / `ownerSpent` | 30,000 / 30,000 (exhausted) |
| Vault balance | 20,000 |
| Owner wallet | 50,000 tUSD8 |
| Velocity | 100,000 / 3,600 s |
| Claude | revoked |
| Codex | active, 20,000 of 30,000 spent |

### Proposed configuration

| Parameter | Proposed | Why |
|---|---|---|
| `setOwnerCap` | **120,000** (lifetime; it must be ≥ the 30,000 already spent) | Headroom 90,000 = the 9 scenario payments |
| Vault balance needed | ≥ 90,000 → **deposit ≥ 70,000** | The Owner holds only 50,000, so they must first move ≥ 20,000 more tUSD8 to `pm-owner` from their own funding source |
| `setVelocity` | **30,000 / 120 s** | Same dynamics as the Anvil scenario |
| Claude | `createSession(claude, 10000, 60000, now+24h, [svc])` → generation 2 | Revoked sessions can be recreated |
| Codex | `revokeSession(codex)` then `createSession(codex, 10000, 60000, now+24h, [svc])` → generation 2 | An active session cannot be recreated (`SessionStillActive`) |
| Summary profile | `PROOFMETER_SUMMARY_PROFILE=demo`, `PROOFMETER_CLOCK=wall` | No time warps on a live chain |

### Owner actions needing separate, explicit approval
Each one is run by the Owner from their own terminal with `--account pm-owner --legacy`. None will be run by an agent.
1. Transfer additional tUSD8 to `pm-owner` (funding, outside this repo).
2. `approve(vault, ≥70000)` on tUSD8.
3. `deposit(≥70000)`.
4. `setOwnerCap(120000)`.
5. `setVelocity(30000, 120)`.
6. `createSession` for Claude (generation 2).
7. `revokeSession(codex)` then `createSession` for Codex (generation 2).
8. During the demo: revoking Claude, and the Codex renewal step of the scenario.

### MCP-driven Aevum payments
Before any live signature, the required harness must freshly verify chain ID 44005 and the exact Owner-approved PolicyVault address; it must reconcile any ambiguous broadcast before retrying and require RPC/explorer agreement before delivery. These controls are tracked in [Issue #13](https://github.com/egpivo/proofmeter/issues/13). Reconciliation of ambiguous broadcasts (H3/H4) is implemented; the fresh pre-sign check (H2) is merged (#16); RPC/explorer agreement (H5) and the timeout demo (H6) come after the first limited live purchase and remain required for the full demo (see [HARNESS_ENGINEERING §1](HARNESS_ENGINEERING.md)). The keystore Agent Session Signer (`PROOFMETER_SIGNER=keystore`) signs only tier-0 `PolicyVault.pay`. On 44005 it signs only with `PROOFMETER_ENABLE_LIVE_SIGNING=44005`; live signing is off by default. The preflight, the exact Owner plan and the first Claude purchase procedure are in [AEVUM_LIVE_MILESTONE1.md](AEVUM_LIVE_MILESTONE1.md). Nothing there has been executed yet.

### Gas
The fork-measured `pay()` costs 135k–205k gas, about 0.0002 tQDAY at 1 gwei. The session wallets hold about 0.0097 tQDAY each, which covers more than 40 payments each.
