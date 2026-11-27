# Aevum Full Demo: Ten-Payment Plan (proposal, not executed)

**Status:** this is a proposal for Owner review. Nothing here has been signed or broadcast. Every Owner transaction, the faucet transfer and every live payment needs separate, explicit Owner approval. Exact calldata must be re-checked against a fresh read-only preflight right before execution.

## 1. Live state (read-only preflight, 2026-11-27, block 4,244,961)
All preflight checks pass:
- chain 44005;
- ServiceRegistry and PolicyVault code match the local build;
- the PolicyVault runtime matches `aevum-testnet.runtime.json` (`MATCH`);
- tUSD8 has 6 decimals;
- the demo service is active (price 10,000, version 1);
- the Provider returns HTTP 402 on chain 44005;
- readiness is consistent with the simulated `pay`.

| Item | Value |
|---|---|
| Faucet `0x3dCe…d8aE` | 4,900,000 tUSD8 raw, 24.92 tQDAY, nonce 5 |
| Owner `0x2C58…C716` | 50,000 tUSD8, allowance 0, 0.04596 tQDAY, nonce 12 |
| Vault | 10,000 tUSD8 |
| Payee | 40,000 tUSD8 |
| `ownerCap` / `ownerSpent` | 40,000 / 40,000 |
| Velocity | 100,000 / 3,600 s; accumulator ≈ 82 (decayed) |
| Claude | generation 2, 10,000 / 10,000 spent, expiry 1797033600. `canPayNow: false` with blockers `[SessionCapExceeded, OwnerCapExceeded]`; simulation reverts `SessionCapExceeded` (consistent) |
| Codex | generation 1, revoked, 20,000 / 30,000. `canPayNow: false` with blockers `[SessionRevoked, OwnerCapExceeded]`; simulation reverts `SessionRevoked` (consistent) |
| tQDAY | Claude 0.00964, Codex 0.00970 |

## 2. Proposed ten-payment budget
| Parameter | Value |
|---|---|
| Faucet → Owner | 100,000 raw (0.10 tUSD8). Owner balance becomes 150,000 |
| `approve` + `deposit` | 90,000. Vault 10,000 → 100,000 |
| `setOwnerCap` | 140,000 = 40,000 spent + 10 × 10,000 |
| `setVelocity` | 30,000 per 120 s half-life |
| Claude | generation 3: `createSession(CLAUDE, 10000, 60000, 1797033600, [SVC])` after revoking generation 2, which is still active |
| Codex | generation 2: `createSession(CODEX, 10000, 60000, 1797033600, [SVC])`. Generation 1 is already revoked |
| During the demo | `revokeSession(CLAUDE)` (scenario 4); `revokeSession(CODEX)`, then `createSession(CODEX, 10000, 10000, 1797033600, [SVC])` gives Codex generation 3 (renewal) |

The end state is `ownerSpent` = `ownerCap` = 140,000, vault 0 and payee 140,000. An eleventh payment would be blocked by the session cap and the Owner cap.

## 3. Owner setup sequence (dry run on a local anvil fork of Aevum, block 4,244,961)
The sequence was replayed on a local fork with impersonated accounts. No key was used and nothing was sent to Aevum. All steps succeed in this order:

| # | Signer | Call | Gas (fork) | Calldata |
|---|---|---|---|---|
| F1 | Faucet (MetaMask) | tUSD8 `transfer(OWNER, 100000)` | 45,271 | `0xa9059cbb0000000000000000000000002c58afb04fd526618f06006c39ee5923b546c71600000000000000000000000000000000000000000000000000000000000186a0` |
| O1 | pm-owner | tUSD8 `approve(VAULT, 90000)` | 55,580 | `0x095ea7b3000000000000000000000000c94a9a0ceda9e43ffbc686b5212db74791d847a00000000000000000000000000000000000000000000000000000000000015f90` |
| O2 | pm-owner | `deposit(90000)` | 60,587 | `0xb6b55f250000000000000000000000000000000000000000000000000000000000015f90` |
| O3 | pm-owner | `setOwnerCap(140000)` | 29,817 | `0xca40012600000000000000000000000000000000000000000000000000000000000222e0` |
| O4 | pm-owner | `setVelocity(30000, 120)` | 46,670 | `0x54ba23b500000000000000000000000000000000000000000000000000000000000075300000000000000000000000000000000000000000000000000000000000000078` |
| O5 | pm-owner | `revokeSession(CLAUDE)` | 28,932 | `0x1fa5d6a4000000000000000000000000aff4162a12273309944e3a9e018b9e3e1c269eca` |
| O6 | pm-owner | `createSession(CLAUDE, 10000, 60000, 1797033600, [SVC])` | 62,826 | `0xe83e7c23…ea60…6b1c8e80…9bba…a3c0` (cast builds it from the command below) |
| O7 | pm-owner | `createSession(CODEX, 10000, 60000, 1797033600, [SVC])` | 62,826 | as O6, with the Codex address |

- **Totals:** Owner setup is 347,238 gas, about 0.00035 tQDAY at 1 gwei; the Owner has 0.04596 tQDAY. F1 costs the faucet about 0.000045 tQDAY.
- **Expected post-setup state (fork):** `ownerCap` 140,000, `ownerSpent` 40,000, vault 100,000, Owner 60,000, Claude generation 3 (0 / 60,000), Codex generation 2 (0 / 60,000).
- **Timing:** set velocity (O4) right before the demo; the accumulator decays to ≈ 0 within minutes at a 120 s half-life.

**F1, the exact first funding transaction (MetaMask, faucet account, a manual token send):**
- Network: QDay Aevum Testnet, chain 44005.
- Token: tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`.
- Recipient: `0x2C58AfB04FD526618F06006C39EE5923b546C716`.
- Amount: **0.1** tUSD8 (100,000 raw at 6 decimals).
- Simulated on the live chain from the faucet: `eth_call` returns `true`; `eth_estimateGas` gives 45,491.
- Expected after: faucet 4,800,000 raw; Owner 150,000 raw.

**O1–O7 (Owner terminal only, one command per approval):**
```bash
export R=https://rpc-test.qday.info V=0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0 T=0x456569838f1d43009A91ebA4263147Afd7233483
export CLAUDE=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA CODEX=0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F
export SVC=0x9bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0 EXPIRY=1797033600
cast send $T "approve(address,uint256)" $V 90000 --account pm-owner --rpc-url $R --legacy                                     # O1
cast send $V "deposit(uint256)" 90000 --account pm-owner --rpc-url $R --legacy                                                  # O2
cast send $V "setOwnerCap(uint256)" 140000 --account pm-owner --rpc-url $R --legacy                                             # O3
cast send $V "setVelocity(uint256,uint256)" 30000 120 --account pm-owner --rpc-url $R --legacy                                  # O4
cast send $V "revokeSession(address)" $CLAUDE --account pm-owner --rpc-url $R --legacy                                          # O5
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CLAUDE 10000 60000 $EXPIRY "[$SVC]" --account pm-owner --rpc-url $R --legacy  # O6
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CODEX 10000 60000 $EXPIRY "[$SVC]" --account pm-owner --rpc-url $R --legacy   # O7
```
Run a fresh read-only preflight after each step. In zsh, don't paste the trailing `# O…` comments unless `setopt interactivecomments` is on.

## 4. The ten payments (replayed on the fork in this order; all as expected)
| Order | Payer | Scenario | Fork result (accumulator after, raw) |
|---|---|---|---|
| P1 | Claude (Claude Code) | 1: real Claude purchase | ok (10,002) |
| P2 | Codex | 2: shared budget, baseline 1 | ok (19,887) |
| P3 (+120 s) | Codex | baseline 2 | ok (19,944) |
| P4 (+120 s) | Codex | baseline 3 | ok (19,972) |
| P5 (+300 s) | Codex | 3: burst 1 | ok (13,531) |
| P6 (+30 s) | Codex | burst 2 | ok (21,378) |
| P7 (+30 s) | Codex | burst 3 | ok (27,977) |
| (attempt) | Claude | 3: blocked | **`VelocityCapExceeded`**, nothing broadcast |
| P8 (+60 s) | Claude | 3: retry after decay | ok (29,668) |
| P10 (+180 s) | Claude | **5: lost-ack recovery (H6)** | ok (20,489) |
| O8 | Owner | 4: `revokeSession(CLAUDE)` | Claude is then blocked: `SessionRevoked` |
| O9, O10 | Owner | 4: `revokeSession(CODEX)`, `createSession(CODEX, 10000, 10000, …)` → generation 3 | generation 2 exhausted before this: `SessionCapExceeded` |
| P9 (+70 s) | Codex | 4: Codex continues after Claude's revoke | ok (23,675) |

- **End state (fork):** `ownerSpent` 140,000 = `ownerCap`, vault 0. A further payment reverts `SessionCapExceeded`.
- **Spend per session:** Claude generation 3 spends 3 × 10,000 (P1, P8, P10); Codex generation 2 spends 6 × 10,000 (P2–P7); Codex generation 3 spends 1 × 10,000 (P9).
- **Retry margin:** the P8 retry window after the block is narrow (accumulator 29,668 of 30,000). Wait at least 60 s, or until the dashboard gauge clears, before retrying.

## 5. Operating procedure and paths (no journal reset, no binding deletion)
| Component | Path (absolute) | Note |
|---|---|---|
| Provider quotes | `$HOME/.proofmeter/live/provider-aevum.sqlite` (`PROVIDER_DB`) | persistent: the same file across every restart |
| Provider ledger | `$HOME/.proofmeter/live/provider-disagreements-aevum.sqlite` (`DISAGREEMENT_DB`) | refused if it aliases `PROVIDER_DB` or `OPS_DB` |
| Shared telemetry | `$HOME/.proofmeter/live/ops-aevum.sqlite` (`OPS_DB`) | Provider, both MCP servers and the indexer |
| Indexer | `$HOME/.proofmeter/live/indexer-aevum.sqlite` (`INDEXER_DB`) | |
| Claude MCP journal | `$HOME/.proofmeter/live/mcp-claude-aevum.sqlite` (`MCP_DB`) | **existing and pinned**; bound to Claude by `~/.proofmeter/sessions/0xaff4….json`. Never reset or move it |
| Claude ledger | default `disagreements-claude.sqlite` next to `MCP_DB` | |
| Codex MCP journal | `$HOME/.proofmeter/live/mcp-codex-aevum.sqlite` | new; the first Codex run binds it permanently. A separate file from Claude's |
| Codex ledger | default `disagreements-codex.sqlite` next to `MCP_DB` | |

**Owner-only setup for Codex** (not done yet):
- `pm-codex` is currently `-rw-r--r--` and will be refused by the signer.
- `~/.proofmeter/secrets/pm-codex.password` does not exist.

In the Owner terminal:
```zsh
chmod 600 ~/.foundry/keystores/pm-codex ~/.foundry/keystores/pm-owner ~/.foundry/keystores/pm-payee ~/.foundry/keystores/pm-provider
( umask 077; IFS= read -rs "?pm-codex keystore password: " P; echo; printf '%s\n' "$P" > ~/.proofmeter/secrets/pm-codex.password; unset P )
cast wallet address --keystore ~/.foundry/keystores/pm-codex --password-file ~/.proofmeter/secrets/pm-codex.password   # must print 0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F
```
Keep the Claude Code deny rules for `~/.foundry/keystores/**` and `~/.proofmeter/secrets/**`. No agent reads these files.

**Processes (all from the repository root, after `pnpm build`, with `umask 077`):**
```zsh
export L=$HOME/.proofmeter/live
# Provider (read-only; H5 explorer is mandatory on Aevum)
PROVIDER_DB=$L/provider-aevum.sqlite OPS_DB=$L/ops-aevum.sqlite DISAGREEMENT_DB=$L/provider-disagreements-aevum.sqlite \
  node packages/provider-api/dist/server.js
# Indexer + dashboard
OPS_DB=$L/ops-aevum.sqlite INDEXER_DB=$L/indexer-aevum.sqlite PROOFMETER_SUMMARY_PROFILE=demo PROOFMETER_CLOCK=wall \
  PORT=8403 node packages/ops-indexer/dist/main.js
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev
```

**Claude Code (real Claude):** register the MCP server once; use the absolute path, because `$HOME` is not expanded in MCP env:
```zsh
claude mcp add proofmeter-claude --scope user \
  -e PROOFMETER_RUNTIME=claude -e PROOFMETER_SESSION_ADDRESS=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA \
  -e PROOFMETER_SIGNER=keystore -e PROOFMETER_KEYSTORE_PATH=/Users/joseph/.foundry/keystores/pm-claude \
  -e PROOFMETER_KEYSTORE_PASSWORD_FILE=/Users/joseph/.proofmeter/secrets/pm-claude.password \
  -e PROOFMETER_ENABLE_LIVE_SIGNING=44005 -e PROOFMETER_PROVIDER_URL=http://127.0.0.1:8402 \
  -e MCP_DB=/Users/joseph/.proofmeter/live/mcp-claude-aevum.sqlite -e OPS_DB=/Users/joseph/.proofmeter/live/ops-aevum.sqlite \
  -- node /Users/joseph/workspaces/github/spatprca/proofmeter/packages/mcp-server/dist/main.js
```
Then ask Claude: `pay_and_call {"resource":"/v1/market-data/ETH","maxAmountRaw":"10000"}`.

**Codex CLI (real Codex), in `~/.codex/config.toml`:**
```toml
[mcp_servers.proofmeter-codex]
command = "node"
args = ["/Users/joseph/workspaces/github/spatprca/proofmeter/packages/mcp-server/dist/main.js"]
env = { PROOFMETER_RUNTIME = "codex", PROOFMETER_SESSION_ADDRESS = "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F", PROOFMETER_SIGNER = "keystore", PROOFMETER_KEYSTORE_PATH = "/Users/joseph/.foundry/keystores/pm-codex", PROOFMETER_KEYSTORE_PASSWORD_FILE = "/Users/joseph/.proofmeter/secrets/pm-codex.password", PROOFMETER_ENABLE_LIVE_SIGNING = "44005", PROOFMETER_PROVIDER_URL = "http://127.0.0.1:8402", MCP_DB = "/Users/joseph/.proofmeter/live/mcp-codex-aevum.sqlite", OPS_DB = "/Users/joseph/.proofmeter/live/ops-aevum.sqlite" }
```

## 6. Scenario 5 on Aevum (H6 lost acknowledgement): recovery uses `recover_payment`, never `pay_and_call`
1. **Proxy:** run `node --experimental-strip-types tests/integration/scripts/ack-drop-proxy.ts https://rpc-test.qday.info 1` in the Owner terminal and note `proxyUrl`.
   - The proxy drops one acknowledgement, and only after the upstream returned a JSON-RPC `result` for `eth_sendRawTransaction`. Rejections pass through.
   - The MCP broadcast is a single non-batch `eth_sendRawTransaction` on a dedicated transport with `retryCount: 0`.
2. **Network file:** write `$L/aevum-via-proxy.json`, the Aevum NetworkConfig with `rpcUrl` = `proxyUrl`.
3. **Second MCP server in Claude Code:** register `proofmeter-claude-faultproxy` with the same env as `proofmeter-claude`, the same pinned `MCP_DB`, plus `PROOFMETER_NETWORK_JSON=$L/aevum-via-proxy.json`. The Provider keeps the direct RPC.
4. **Payment:** ask Claude to call `pay_and_call` on **`proofmeter-claude-faultproxy`**, once. Expected:
   - `pending` / `broadcast_unknown` with a `requestId` and `txHash`. **Record both.**
   - On stop (Ctrl-C), the proxy's stderr shows `{"sendRawForwarded":1,"acksDropped":1,…}`. That is the capture of upstream acceptance and the counters.
   - `cast receipt <txHash> --rpc-url https://rpc-test.qday.info` shows the transaction mined.
5. **Remove the fault server:** stop the proxy and run `claude mcp remove proofmeter-claude-faultproxy`. Restart Claude Code. Startup reconciliation only reconciles: the row becomes `rpc_verified` and the quote stays issued.
6. **Recover:** ask Claude to call **`recover_payment {"requestId":"<original>","txHash":"<original>"}`** on `proofmeter-claude`.
   - Expected: the same ids, H5 `agree`, delivered, and a `recoveries` row in `disagreements-claude.sqlite`.
   - **Never** use `pay_and_call` for this step. A `pay_and_call` for another resource is refused with `unresolved_payment_exists` until recovery.
7. **Verify (read-only):** one Receipt, one tUSD8 Transfer, `ownerSpent` +10,000, Claude nonce +1, one delivered quote for the original requestId.

The same sequence runs on local Anvil through the real stdio MCP server (`tests/integration/test/h6-mcp-restart.test.ts`).

## 7. Known hygiene item (no action taken)
`~/.proofmeter/sessions` holds 11 test-only bindings, plus the live Claude binding. Their journals are missing `$TMPDIR/proofmeter-ks-*` files. They were written by the keystore-signer end-to-end test, which uses the default session registry. They are harmless to the live Claude binding, and they were not deleted (per instruction). A follow-up should point that test at a temporary registry, as `h6-mcp-restart.test.ts` already does.
