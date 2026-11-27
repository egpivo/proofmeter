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

### Current live state (after M1, block 4,220,329)
The existing deployment (vault `0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`) after the M1 limited live payment ([AEVUM_LIVE_MILESTONE1 §6](AEVUM_LIVE_MILESTONE1.md)):

| Item | Value |
|---|---|
| `ownerCap` / `ownerSpent` | 40,000 / 40,000 (exhausted) |
| Vault balance | 10,000 |
| Owner wallet | 50,000 tUSD8 (150,000 after the planned 0.10 tUSD8 faucet transfer) |
| Velocity | 100,000 / 3,600 s |
| Claude | generation 2, active until 1797033600, 10,000 of 10,000 spent |
| Codex | generation 1, revoked |

### Proposed configuration

| Parameter | Proposed | Why |
|---|---|---|
| `setOwnerCap` | **130,000** (lifetime; ownerSpent is 40,000); 140,000 if scenario 5 runs live | Headroom 90,000 = the 9 payments of scenarios 1–4; see the budget gap below |
| Vault balance needed | ≥ 90,000 → **deposit ≥ 80,000** | The vault holds 10,000. The Owner's 50,000 is not enough, so the planned 100,000 faucet transfer to `pm-owner` comes first |
| `setVelocity` | **30,000 / 120 s** | Same dynamics as the Anvil scenario |
| Claude | `revokeSession(claude)`, then `createSession(claude, 10000, 60000, now+24h, [svc])` → generation 3 | Generation 2 is still active (unexpired), so it cannot be recreated without a revoke (`SessionStillActive`) |
| Codex | `createSession(codex, 10000, 60000, now+24h, [svc])` → generation 2 | Already revoked in M1 |
| Summary profile | `PROOFMETER_SUMMARY_PROFILE=demo`, `PROOFMETER_CLOCK=wall` | No time warps on a live chain |

### Payment budget and the timeout scenario (gap)
The nine payments cover scenarios 1–4 (velocity, shared budget, revoke and renew), counted from A.4:

| # | Payer | Purpose |
|---|---|---|
| 1 | Claude | first payment |
| 2–4 | Codex | baseline #1–#3 |
| 5–7 | Codex | burst |
| — | Claude | blocked by `VelocityCapExceeded`: simulated only, no transaction, no spend |
| 8 | Claude | retry after decay |
| 9 | Codex | after Claude is revoked and Codex renewed |

**Scenario 5 (H6, RPC-timeout recovery) is not inside these nine.** Its pass condition is exactly one mined payment, so a live run needs a **tenth payment of 10,000**. If it is run live:
- `setOwnerCap(140000)` instead of 130,000;
- vault ≥ 100,000, so `approve` and `deposit(90000)` instead of 80,000. The Owner's 150,000 after the faucet transfer still covers it.
- Run it on a session with remaining cap, for example Claude generation 3 before it is revoked: 2 of 6 payments used. Space it at least one half-life (120 s) after the last payment, so velocity does not block it.

The alternative is to show scenario 5 on local Anvil only and keep the nine-payment budget. This document does not decide between the two. The Owner chooses when approving the full-demo setup.

### Owner actions needing separate, explicit approval
Each one is run by the Owner from their own terminal with `--account pm-owner --legacy`. None will be run by an agent. Exact calldata comes from a fresh preflight at that time.
1. Transfer 0.10 tUSD8 (100,000 raw) from the faucet wallet to `pm-owner` (funding, outside this repo).
2. `approve(vault, 80000)` on tUSD8.
3. `deposit(80000)`.
4. `setOwnerCap(130000)`.
5. `setVelocity(30000, 120)`.
6. `revokeSession(claude)`, then `createSession` for Claude (generation 3).
7. `createSession` for Codex (generation 2).
8. During the demo: revoking Claude, and the Codex renewal step of the scenario.

### B.5 Scenario 5 on Aevum: lost acknowledgement (prepared, NOT executed)
H6 is implemented and passes on local Anvil (`tests/integration/test/h6-fault-injection.test.ts`). Running it on Aevum needs:
- separate explicit Owner approval of that one payment;
- the tenth-payment budget decision above.

Procedure, when approved:
1. **Preflight:** read-only preflight; Claude must have a remaining session cap and Owner headroom of at least 10,000.
2. **Proxy:** in the Owner's terminal, run `node --experimental-strip-types tests/integration/scripts/ack-drop-proxy.ts https://rpc-test.qday.info 1`. It prints a local `proxyUrl`.
3. **Network file:** write a NetworkConfig JSON equal to Aevum, except `rpcUrl` = that `proxyUrl`, and point **only the MCP process** at it (`PROOFMETER_NETWORK_JSON`). The Provider keeps the direct RPC and the pinned explorer. The H2 boundary still checks chain 44005, the vault, the runtime code and the signer through the proxy, which forwards every call unchanged.
4. **First run:** the scripted purchase (route a), once. Expected:
   - `broadcast_unknown` with the original requestId and txHash;
   - the transaction mined on Aevum;
   - no resend.
5. **Restart and recover (recovery-only):** stop the proxy and point `PROOFMETER_NETWORK_JSON` back at plain Aevum (or unset it). Restart the MCP server.
   - Startup reconciliation reads the chain only. It moves the row to `rpc_verified` but does **not** claim or deliver it, so the result cannot be consumed by a process nobody is reading.
   - A `pay_and_call` for **another** resource is refused with `unresolved_payment_exists` (no quote, no signature).
   - Call the MCP tool **`recover_payment {requestId, txHash}`** with the ORIGINAL ids from step 4. It never quotes, signs or broadcasts. It reconciles, claims through H5 and returns the resource and audit for those exact ids. Calling it again after delivery replays the stored result.
   - Expected: one Receipt, one Transfer, one ownerSpent increment, one broadcast, one delivery, and a `recoveries` row in the Agent's ledger.
   - This exact sequence runs on Anvil through the real stdio MCP server in `tests/integration/test/h6-mcp-restart.test.ts`.
6. **Never:** a second quote, signature or broadcast. If the explorer lags, the result stays pending; re-run later. Never pay again.

The proxy never runs Owner transactions or changes contract policy.

### MCP-driven Aevum payments
Before any live signature, the required harness must freshly verify chain ID 44005 and the exact Owner-approved PolicyVault address; it must reconcile any ambiguous broadcast before retrying and require RPC/explorer agreement before delivery. These controls are tracked in [Issue #13](https://github.com/egpivo/proofmeter/issues/13). Reconciliation of ambiguous broadcasts (H3/H4) is implemented; the fresh pre-sign check (H2) is merged (#16); RPC/explorer agreement (H5) and the timeout demo (H6) are still pending after the first limited live purchase (M1, passed) and remain required for the full demo (see [HARNESS_ENGINEERING §1](HARNESS_ENGINEERING.md)). The keystore Agent Session Signer (`PROOFMETER_SIGNER=keystore`) signs only tier-0 `PolicyVault.pay`. On 44005 it signs only with `PROOFMETER_ENABLE_LIVE_SIGNING=44005`; live signing is off by default. The preflight, the Owner plan and the first Claude purchase are in [AEVUM_LIVE_MILESTONE1.md](AEVUM_LIVE_MILESTONE1.md). M1 (one limited payment through the scripted MCP client, route a) passed on 2026-11-27 with RPC-only verification. Claude Code (route b) has not paid live yet.

### Gas
The fork-measured `pay()` costs 135k–205k gas, about 0.0002 tQDAY at 1 gwei. The session wallets hold about 0.0097 tQDAY each, which covers more than 40 payments each.
