> ARCHIVE ONLY — historical plan and evidence from 2026-11-27 to 2026-11-28. Do not execute this plan. The current live demo is the smaller two-payment plan in docs/AEVUM_FULL_DEMO_PLAN.md.

# Archived: Aevum Ten-Payment Run Record (2026-11-27 to 2026-11-28)

**ARCHIVE ONLY.** This file preserves the historical ten-payment proposal, execution record and evidence from 2026-11-27 to 2026-11-28. It is not the current demo plan and must not be used to execute another run. The current two-payment plan is in [AEVUM_FULL_DEMO_PLAN.md](../AEVUM_FULL_DEMO_PLAN.md).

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
- **Velocity timing uses live readiness, not the clock.** The delays above are only what the fork replay used. Before each live payment, read the MCP `get_budget` meter or run the read-only preflight, and pay only when the simulated `pay` would succeed. The fork's P8 retry cleared with a narrow margin (accumulator 29,668 of 30,000).
- **Owner transactions:** 7 setup (O1–O7) + 3 during the demo (O8–O10), plus the separate faucet transfer F1. Each one needs its own explicit approval.

## 5. Operating procedure and paths (no journal reset, no binding deletion)
| Component | Path (absolute) | Note |
|---|---|---|
| **M1 Provider DB (existing)** | `<REPO>/.proofmeter/provider.sqlite` (plus `-wal`/`-shm`, gitignored) | **Verified read-only:** it holds exactly one quote, the M1 request `0x62c84e04…a075`, `delivered`, tx `0xc50573fd…4ee9`. Keep it unchanged as the M1 record: never delete, move or reuse it for the demo |
| Provider quotes (demo) | `<HOME>/.proofmeter/live/provider-aevum.sqlite` (`PROVIDER_DB`) | new; the same file across every demo restart |
| Provider ledger | `<HOME>/.proofmeter/live/provider-disagreements-aevum.sqlite` (`DISAGREEMENT_DB`) | refused if it aliases `PROVIDER_DB` or `OPS_DB` |
| Shared telemetry | `<HOME>/.proofmeter/live/ops-aevum.sqlite` (`OPS_DB`) | Provider, both MCP servers and the indexer |
| Indexer | `<HOME>/.proofmeter/live/indexer-aevum.sqlite` (`INDEXER_DB`) | |
| Claude MCP journal | `<HOME>/.proofmeter/live/mcp-claude-aevum.sqlite` (`MCP_DB`) | **existing and pinned**; bound to Claude by `~/.proofmeter/sessions/0xaff4….json` |
| Claude ledger | default `disagreements-claude.sqlite` next to `MCP_DB` | |
| Codex MCP journal | `<HOME>/.proofmeter/live/mcp-codex-aevum.sqlite` | new; the first Codex run binds it permanently |
| Codex ledger | default `disagreements-codex.sqlite` next to `MCP_DB` | |

**Preservation rules:**
- Never delete, reset, move or rename any journal, ledger, Provider DB or `~/.proofmeter/sessions/*.json`.
- A failed or aborted run leaves every file in place; the next run reconciles from it.
- Recovery of an earlier payment uses `recover_payment` only.

### 5.1 Owner-only Codex key preparation (not done yet)
Current state, from a listing of names and modes only (no contents read):
- `~/.foundry/keystores/pm-codex` is `-rw-r--r--`, so the signer will refuse it. `pm-owner`, `pm-payee` and `pm-provider` are also `0644`.
- `~/.proofmeter/secrets/pm-codex.password` does not exist.

In the Owner's own terminal (never through an AI runtime):
```zsh
chmod 700 ~/.foundry/keystores
chmod 600 ~/.foundry/keystores/pm-codex ~/.foundry/keystores/pm-owner ~/.foundry/keystores/pm-payee ~/.foundry/keystores/pm-provider
( umask 077; IFS= read -rs "?pm-codex keystore password: " P; echo; printf '%s\n' "$P" > ~/.proofmeter/secrets/pm-codex.password; unset P )   # zsh
ls -l ~/.foundry/keystores/pm-codex ~/.proofmeter/secrets/pm-codex.password
cast wallet address --keystore ~/.foundry/keystores/pm-codex --password-file ~/.proofmeter/secrets/pm-codex.password
```
- Both files must be `-rw-------`.
- The last line must print `0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F`. `Mac Mismatch` means a wrong password; rewrite the file.
- In bash, use `read -rs -p "…" P` instead.
- Don't paste trailing `#` comments into an interactive zsh.
- Keep the Claude Code deny rules for `~/.foundry/keystores/**` and `~/.proofmeter/secrets/**`.

### 5.2 Live signing only during an approved run
- **No permanent registration:** never register a live-signing MCP server at user scope, and don't add it to `~/.codex/config.toml`. Each approved run uses a **per-run** config file under `<HOME>/.proofmeter/live/run/`, mode `0600`. It contains only paths and addresses, never a key or password. It is the only place `PROOFMETER_ENABLE_LIVE_SIGNING=44005` appears.
- **Signing stays off by default:** without that variable, the server refuses to sign on 44005.
- **Create the run files only after approval**, right before the run, and remove them in the shutdown step.

```zsh
umask 077; export L=$HOME/.proofmeter/live; mkdir -p $L/run && chmod 700 $L/run
# Provider (read-only, never signs; H5 explorer mandatory on Aevum) and indexer/dashboard
PROVIDER_DB=$L/provider-aevum.sqlite OPS_DB=$L/ops-aevum.sqlite DISAGREEMENT_DB=$L/provider-disagreements-aevum.sqlite \
  node packages/provider-api/dist/server.js
OPS_DB=$L/ops-aevum.sqlite INDEXER_DB=$L/indexer-aevum.sqlite PROOFMETER_SUMMARY_PROFILE=demo PROOFMETER_CLOCK=wall \
  PORT=8403 node packages/ops-indexer/dist/main.js
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev
```

**Claude Code (real Claude), for this session only.** Write `$L/run/claude-mcp.json`:
```json
{ "mcpServers": { "proofmeter-claude": {
  "command": "node", "args": ["<REPO>/packages/mcp-server/dist/main.js"],
  "env": { "PROOFMETER_RUNTIME": "claude", "PROOFMETER_SESSION_ADDRESS": "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA",
    "PROOFMETER_SIGNER": "keystore", "PROOFMETER_KEYSTORE_PATH": "<HOME>/.foundry/keystores/pm-claude",
    "PROOFMETER_KEYSTORE_PASSWORD_FILE": "<HOME>/.proofmeter/secrets/pm-claude.password",
    "PROOFMETER_ENABLE_LIVE_SIGNING": "44005", "PROOFMETER_PROVIDER_URL": "http://127.0.0.1:8402",
    "MCP_DB": "<HOME>/.proofmeter/live/mcp-claude-aevum.sqlite", "OPS_DB": "<HOME>/.proofmeter/live/ops-aevum.sqlite" } } } }
```
Start Claude Code with `claude --mcp-config $L/run/claude-mcp.json --strict-mcp-config`. Nothing is written to user or project MCP settings; when the session exits, the server is gone. Then ask: `pay_and_call {"resource":"/v1/market-data/ETH","maxAmountRaw":"10000"}`.

**Codex CLI (real Codex), for this session only.** Pass the server as per-invocation `-c` overrides instead of editing `~/.codex/config.toml` (check the exact `-c` syntax with `codex --help` first):
```zsh
codex -c 'mcp_servers.proofmeter-codex.command="node"' \
  -c 'mcp_servers.proofmeter-codex.args=["<REPO>/packages/mcp-server/dist/main.js"]' \
  -c 'mcp_servers.proofmeter-codex.env={PROOFMETER_RUNTIME="codex",PROOFMETER_SESSION_ADDRESS="0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F",PROOFMETER_SIGNER="keystore",PROOFMETER_KEYSTORE_PATH="<HOME>/.foundry/keystores/pm-codex",PROOFMETER_KEYSTORE_PASSWORD_FILE="<HOME>/.proofmeter/secrets/pm-codex.password",PROOFMETER_ENABLE_LIVE_SIGNING="44005",PROOFMETER_PROVIDER_URL="http://127.0.0.1:8402",MCP_DB="<HOME>/.proofmeter/live/mcp-codex-aevum.sqlite",OPS_DB="<HOME>/.proofmeter/live/ops-aevum.sqlite"}'
```

### 5.3 Shutdown and signing-disable (after every run, approved or aborted)
1. Exit the Claude Code and Codex sessions. Their MCP child processes end with them.
2. Confirm there are no live MCP servers left: `pgrep -fl 'mcp-server/dist/main.js'` prints nothing. `claude mcp list` and `~/.codex/config.toml` show no `proofmeter` entry.
3. Stop the Provider, indexer, dashboard and any fault proxy (Ctrl-C). Record the proxy's final stats line first.
4. Remove the per-run files: `rm $L/run/claude-mcp.json $L/run/*.json`. They hold paths only; this does **not** touch journals, ledgers, DBs or bindings.
5. In every terminal used: `unset PROOFMETER_ENABLE_LIVE_SIGNING PROOFMETER_SIGNER PROOFMETER_KEYSTORE_PATH PROOFMETER_KEYSTORE_PASSWORD_FILE`.
6. Run a final read-only preflight. Record ownerSpent, the sessions, and any unresolved journal rows (`reconcilePending` output on the next start).

## 6. Scenario 5 on Aevum (H6 lost acknowledgement): recovery uses `recover_payment`, never `pay_and_call`
1. **Proxy:** run `node --experimental-strip-types tests/integration/scripts/ack-drop-proxy.ts https://rpc-test.qday.info 1` in the Owner terminal and note `proxyUrl`.
   - The proxy drops one acknowledgement, and only after the upstream returned a JSON-RPC `result` for `eth_sendRawTransaction`. Rejections pass through.
   - The MCP broadcast is a single non-batch `eth_sendRawTransaction` on a dedicated transport with `retryCount: 0`.
2. **Network file:** write `$L/aevum-via-proxy.json`, the Aevum NetworkConfig with `rpcUrl` = `proxyUrl`.
3. **Fault-injection config:** write `$L/run/claude-mcp-faultproxy.json`, the same as `claude-mcp.json` but with the server named `proofmeter-claude-faultproxy` and `PROOFMETER_NETWORK_JSON=$L/aevum-via-proxy.json` added. Start Claude Code with `claude --mcp-config $L/run/claude-mcp-faultproxy.json --strict-mcp-config`. The Provider keeps the direct RPC.
4. **Payment:** ask Claude to call `pay_and_call` on **`proofmeter-claude-faultproxy`**, once. Expected:
   - `pending` / `broadcast_unknown` with a `requestId` and `txHash`. **Record both.**
   - On stop (Ctrl-C), the proxy's stderr shows `{"sendRawForwarded":1,"acksDropped":1,…}`. That is the capture of upstream acceptance and the counters.
   - `cast receipt <txHash> --rpc-url https://rpc-test.qday.info` shows the transaction mined.
5. **Remove the fault server:** exit Claude Code, stop the proxy (record its stats line), and delete `claude-mcp-faultproxy.json`. Start Claude Code again with `--mcp-config $L/run/claude-mcp.json --strict-mcp-config`. Startup reconciliation only reconciles: the row becomes `rpc_verified` and the quote stays issued.
6. **Recover:** ask Claude to call **`recover_payment {"requestId":"<original>","txHash":"<original>"}`** on `proofmeter-claude`.
   - Expected: the same ids, H5 `agree`, delivered, and a `recoveries` row in `disagreements-claude.sqlite`.
   - **Never** use `pay_and_call` for this step. A `pay_and_call` for another resource is refused with `unresolved_payment_exists` until recovery.
7. **Verify (read-only):** one Receipt, one tUSD8 Transfer, `ownerSpent` +10,000, Claude nonce +1, one delivered quote for the original requestId.

The same sequence runs on local Anvil through the real stdio MCP server (`tests/integration/test/h6-mcp-restart.test.ts`).

## 7. Known hygiene item (no action taken)
`~/.proofmeter/sessions` holds 11 test-only bindings, plus the live Claude binding. Their journals are missing `$TMPDIR/proofmeter-ks-*` files. They were written by the keystore-signer end-to-end test, which uses the default session registry. They are harmless to the live Claude binding, and they were not deleted (per instruction). A follow-up should point that test at a temporary registry, as `h6-mcp-restart.test.ts` already does.

## 8. F1 refresh (read-only, block 4,245,806)
State is unchanged since block 4,244,961, and the full preflight still passes (block 4,245,814).

| Field | Value |
|---|---|
| Chain | 44005 (QDay Aevum Testnet) |
| From | Faucet `0x3dCe28873Fe151475D01522BA242C0859800d8aE` (MetaMask only), nonce 5, 24.92 tQDAY |
| To (token contract) | tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` (symbol `tUSD8`, 6 decimals, 1,496 bytes of code) |
| Method | `transfer(address,uint256)` |
| Recipient | Owner `0x2C58AfB04FD526618F06006C39EE5923b546C716` |
| Amount | 100,000 raw = **0.1 tUSD8** |
| Value | 0 tQDAY |
| Calldata | `0xa9059cbb0000000000000000000000002c58afb04fd526618f06006c39ee5923b546c71600000000000000000000000000000000000000000000000000000000000186a0` |
| Simulation | `eth_call` from the faucet returns `true` |
| Gas | estimate 45,491 (fork run used 45,271); legacy, 1 gwei → about 0.000045 tQDAY |
| Expected after | faucet 4,800,000 raw; Owner 150,000 raw; Vault 10,000 (unchanged); no vault, cap or session change |

## 9. Privacy audit (read-only; nothing rewritten)
- **Local paths:** commit `e5295c2` on `docs/full-demo-plan` contains local absolute paths (`/Users/<name>/…`). `34380b6` replaced them with `<HOME>`/`<REPO>`. No other ref contains such paths, and `main` contains none. A squash merge keeps `e5295c2` out of `main`. Removing it from the branch would need a force-push, and is done only with approval.
- **Commit metadata:** author and committer emails are the repository owner's configured git identity on every commit. That is a deliberate git setting, not file content.
- **Email-like strings in content:** only test fixtures (`p@x.test`, `secret@rpc.example`).
- **Evidence files:** contain public on-chain data and the demo fixture only. No keystores, passwords, journals or session bindings are tracked.

## 10. Setup executed (2026-11-27), verified read-only against the chain
All on chain 44005. Every successful receipt was checked against its prepared calldata and expected events. Gas is in units; fees are at 1 gwei (legacy, except F1, which MetaMask sent as type 2).

| Step | Transaction | Nonce | Block | Gas used | Result |
|---|---|---|---|---|---|
| F1 faucet → Owner, 100,000 raw | `0xae8dfe9bcf6059899522153907f21d0b26e3fb5aeccd9c41bdb9c396477a961c` | 5 (faucet) | 4,246,496 | 45,271 | success; one tUSD8 `Transfer` |
| O1 `approve(VAULT, 90000)` | `0x5c0348a634ac2aaaca08b0a0f829ea8c24d9967739ceafc82b2bc9a9cc9fc9f9` | 12 | 4,246,643 | 55,580 | success; one `Approval` |
| O2 `deposit(90000)` | `0x0d294f931374d1481ed45855600601f40e73265c990f4f003a64b2749b134adb` | 13 | 4,246,692 | 60,587 | success; `Transfer` and `Deposited` |
| O3 `setOwnerCap(140000)` | `0x60af8e42862c53f73dcb3a831a0fa3f887ee820c644a1685a180a5eb8605edb6` | 14 | 4,246,745 | 29,817 | success |
| O4 attempt 1 `setVelocity(30000, 120)` | `0x75ea6df1d1e6059609fe9fa28fce697484013da233592ac77fbab9d4b5f39752` | 15 | 4,246,833 | 46,670 | **reverted (`OutOfGas`)**: no state change, fee only |
| O4 attempt 2 (resend) | `0xb4f94414fb55a73beaee2a961122457d06d7e2205ae49bfee8db93e02955ecf5` | 16 | 4,246,855 | 46,600 | success |
| O5 `revokeSession(CLAUDE)` | `0x31df50c13fba0088d102bf087738d2f0236c7f15fc01891f4720715102ccce6c` | 17 | 4,246,961 | 28,932 | success; Claude generation 2 revoked |
| O6 `createSession(CLAUDE, 10000, 60000, 1797033600, [SVC])` | `0x22fd453680ef53d34a6f5d7d10592c98289ff3a3822ea87135711479314eee59` | 18 | 4,247,006 | 62,826 | success; Claude **generation 3** |
| O7 `createSession(CODEX, 10000, 60000, 1797033600, [SVC])` | `0x3e7da85be876bde7c6374018b3abbc218ecc7ad9e463260c25b2e11b9f1bbea2` | 19 | 4,247,063 | 62,826 | success; Codex **generation 2** |

**The reverted O4 attempt:** `cast` used its own estimate (46,670) as the gas limit. `setVelocity` checkpoints the decaying accumulator, so its cost depends on the block it lands in, and the call ran out of gas at exactly that limit. The EVM rolled back everything, so nothing changed except the fee (about 0.0000467 tQDAY). From O5 on, every command carried an explicit `--gas-limit` with headroom. Keep doing that for O8–O10.

**Post-setup state (read-only preflight, block 4,247,077; all checks pass):**
- **Budget:** `ownerCap` 140,000; `ownerSpent` 40,000; headroom 100,000.
- **Balances:** Vault 100,000; Owner 60,000; payee 40,000; Owner's approval to the Vault 0.
- **Velocity:** 30,000 per 120 s.
- **Claude:** generation 3, 0 / 60,000, `canPayNow: true`, simulated payment would succeed.
- **Codex:** generation 2, 0 / 60,000, `canPayNow: true`, simulated payment would succeed.
- **Live signing:** disabled and unconfigured; no MCP server running.

## 11. P1 run sheet (prepared 2026-11-27; executed, see section 12)
P1 is the first demo payment: Claude, generation 3, one `pay_and_call` of 10,000 raw through **real Claude Code**. This sheet is not authorization. The Owner approves the run explicitly, and approves the payment again at the Claude Code permission prompt.

### 11.1 Read-only baseline (verified before P1)
The read-only Provider, ops indexer and dashboard run on the approved persistent paths. No MCP server is running, and live signing is off.

| Item | Observed (block ≈ 4,247,390) |
|---|---|
| Provider `127.0.0.1:8402` | `/health` → chain 44005, vault `0xc94a…47A0`. `PROVIDER_DB=<HOME>/.proofmeter/live/provider-aevum.sqlite`. The H5 explorer is mandatory and pinned to `https://explorer-test.qday.info` |
| Ops indexer `127.0.0.1:8403` | indexed from the deployment block, `status: ok`. `INDEXER_DB`, `OPS_DB` under `<HOME>/.proofmeter/live/`; `PROOFMETER_SUMMARY_PROFILE=demo`; `POLL_SECONDS=2` |
| Dashboard `127.0.0.1:5173` | Vite dev server, proxying `/ops` to 8403 |
| Owner cap / spent / remaining | 0.140000 / 0.040000 / **0.100000** tUSD8 (140,000 / 40,000 / 100,000 raw) |
| Vault balance | **0.100000** tUSD8 (100,000 raw) |
| Velocity | cap **0.030000** tUSD8 (30,000 raw), half-life **120 s**, accumulator ≈ 0 |
| Claude | **generation 3**, spent 0 of 0.060000 tUSD8, per-tx cap 0.010000, active, expiry 2026-12-12 |
| Codex | **generation 2**, spent 0 of 0.060000, per-tx cap 0.010000, active, same expiry |

**Dashboard checks (rendered in a browser):**
- **Shared budget bar:** Claude 0.02 (2 receipts: M1 plus the 2026-11-23 smoke test) + Codex 0.02 (2) + Remaining 0.10 = OwnerCap 0.14, matching `ownerSpent − receipts = 0`.
- **Velocity gauge:** accumulator 0.000002 against a 0.03 cap, with a projection labelled "Derived projection assuming no new payments (not historical observations)".
- **Timeline:** 9 events; each payment and revocation links to `explorer-test.qday.info/tx/<hash>`, including M1 (`0xc50573…cc4ee9`) and O5 (`0x31df50…ccce6c`).
- **Provenance labels:** "On-chain fact" for chain reads and events, and "Derived summary" for projections and rate summaries. The receipts table shows "Receipt ↔ Transfer verified", which is the indexer's own chain-level check. **M1 is not shown as explorer-corroborated**: H5 delivery evidence (`settlementEvidence`) isn't displayed on the dashboard at all.

**Observations to keep in mind (no code changed):**
1. **Reconciliation label.** The "segments may be incomplete" note appears whenever the indexer checkpoint is behind the head, which is nearly always on a chain with 1 s blocks. The difference figure (`ownerSpent − receipts = 0`) is exact; treat the label as conservative.
2. **Timeline.** It lists payments and revocations only. `createSession` events (O6 and O7) are not shown.
3. **Console.** React logs a duplicate-key warning for two identical "Claude session was revoked successfully" summary lines (two real revocations). It's cosmetic.
4. **Deny rules.** `~/.claude/settings.json` has **no** `permissions.deny` rules, so the keystore and secrets path protections are not active. Section 11.3 adds them for the run only.

### 11.2 Preconditions the Owner must complete first
- Nothing in the P1 run needs Codex. The Codex steps in section 5.1 are needed before P2.
- `~/.foundry/keystores/pm-claude` is `0600` and `~/.proofmeter/secrets/pm-claude.password` is `0600` (both verified by listing).
- Claude's session binding stays `~/.proofmeter/sessions/0xaff4….json` → `<HOME>/.proofmeter/live/mcp-claude-aevum.sqlite`. The same `MCP_DB` value is used in the config below.

### 11.3 Per-run files (create only after approval; mode 0600; paths only, no secrets)
```zsh
umask 077; export L=$HOME/.proofmeter/live; mkdir -p $L/run && chmod 700 $L/run
```
`$L/run/claude-mcp.json` (replace `<HOME>` and `<REPO>` with absolute paths; `$HOME` is not expanded here):
```json
{ "mcpServers": { "proofmeter-claude": {
  "command": "node", "args": ["<REPO>/packages/mcp-server/dist/main.js"],
  "env": {
    "PROOFMETER_RUNTIME": "claude",
    "PROOFMETER_SESSION_ADDRESS": "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA",
    "PROOFMETER_SIGNER": "keystore",
    "PROOFMETER_KEYSTORE_PATH": "<HOME>/.foundry/keystores/pm-claude",
    "PROOFMETER_KEYSTORE_PASSWORD_FILE": "<HOME>/.proofmeter/secrets/pm-claude.password",
    "PROOFMETER_ENABLE_LIVE_SIGNING": "44005",
    "PROOFMETER_MAX_PAYMENT_RAW": "10000",
    "PROOFMETER_MAX_FEE_WEI": "2000000000000000",
    "PROOFMETER_PROVIDER_URL": "http://127.0.0.1:8402",
    "MCP_DB": "<HOME>/.proofmeter/live/mcp-claude-aevum.sqlite",
    "OPS_DB": "<HOME>/.proofmeter/live/ops-aevum.sqlite",
    "PROOFMETER_DISAGREEMENT_DB": "<HOME>/.proofmeter/live/disagreements-claude.sqlite"
  } } } }
```
`$L/run/claude-settings.json` (per-run deny rules; path rules don't fence the shell completely, so keep Bash prompts on and never auto-approve):
```json
{ "permissions": { "deny": [
  "Read(~/.foundry/keystores/**)", "Read(~/.proofmeter/secrets/**)", "Read(~/.proofmeter/sessions/**)",
  "Edit(~/.proofmeter/**)", "Write(~/.proofmeter/**)"
] } }
```

### 11.4 Launch (Owner terminal; default permission mode, so the payment tool prompts)
```zsh
cd <REPO>
claude --mcp-config $L/run/claude-mcp.json --strict-mcp-config --settings $L/run/claude-settings.json
```
`--strict-mcp-config` loads only the ProofMeter server, and nothing is written to user or project MCP settings. Don't use `--allowedTools` or `--permission-mode bypassPermissions`: the Owner must see the prompt for `mcp__proofmeter-claude__pay_and_call` and approve that one call.

Prompt for Claude Code:
> Call the `pay_and_call` tool of the `proofmeter-claude` MCP server exactly once with resource `/v1/market-data/ETH` and `maxAmountRaw` `10000`. Do not retry, do not call it again, and do not call any other tool except `get_receipts` afterwards. If the result is an error or `pending`, stop and show me the full result.

If the result is `broadcast_unknown` or any pending outcome, **do not rerun `pay_and_call`**. Use `recover_payment` with the original requestId and txHash, or send me the output.

### 11.5 Expected result and post-state (to be verified read-only after the run)
- **Tool result:** `delivered`, `agentVerification.status` `verified`, a requestId and a transaction hash, and an audit with `settlementEvidence`:
  - `explorer.status: agree`, origin `https://explorer-test.qday.info`;
  - `chainIdentity: not_independently_verified`;
  - `rpc.recheckedBeforeDelivery: true`;
  - an interpretation stating it is corroboration, not consensus.
- **Chain:** exactly one successful receipt to the Vault from Claude; one `Receipt` event (session = Claude, generation 3, amount 10,000); one tUSD8 `Transfer` Vault → payee for 10,000; `ownerSpent` 40,000 → **50,000**; Vault 100,000 → **90,000**; payee 40,000 → **50,000**.
- **Claude session:** generation 3, spent **10,000** of 60,000 (remaining 50,000).
- **Velocity:** accumulator ≈ 10,000 raw, decaying with a 120 s half-life, against the 30,000 cap.
- **Codex:** unchanged (generation 2, 0 / 60,000). Owner balance unchanged at 60,000.
- **Local state:** the Provider quote for the request is `delivered` with that txHash. `mcp-claude-aevum.sqlite` has a new `delivered` journal row, and its session binding is unchanged. The Provider's disagreement ledger and the Claude ledger stay empty.
- **H5 check (read-only, after the run):** `pnpm --filter @proofmeter/integration-tests h5:m1-check <txHash>` returns `agree`.

### 11.6 Shutdown (after the run, and also if aborted)
1. Exit Claude Code (`/exit`). Its MCP child ends with it.
2. `pgrep -fl 'mcp-server/dist/main.js'` must print nothing; `claude mcp list` must show no `proofmeter` entry.
3. `rm $L/run/claude-mcp.json $L/run/claude-settings.json` (paths only; journals, ledgers and bindings stay).
4. `unset PROOFMETER_ENABLE_LIVE_SIGNING PROOFMETER_SIGNER PROOFMETER_KEYSTORE_PATH PROOFMETER_KEYSTORE_PASSWORD_FILE` in any terminal that set them.
5. Leave the Provider, indexer and dashboard running for P2, or stop them with Ctrl-C or `pkill -f 'provider-api/dist/server.js|ops-indexer/dist/main.js'`.
6. Run the read-only preflight and record the new state.

## 12. P1 executed (2026-11-27): payment correct, but delivered by a stale Provider
**Payment (verified read-only against the chain):** tx `0xb3319295bec0995af3d5a01e4e835a856560a085204d4106183abd3bf6fe5300`, block 4,258,803, status success, 157,321 gas, Claude nonce 2.
- **Events:** exactly one tUSD8 `Transfer` (Vault → payee, 10,000) and one Vault `Receipt` (session = Claude, generation 3, requestId `0xa961fa9e…9e8c`).
- **State:** `ownerSpent` 50,000, Vault 90,000, payee 50,000, Owner 60,000. Claude generation 3 has spent 10,000 of 60,000; Codex is unchanged.
- **Journal:** the row went `quoted>validated>simulated>signed>pending>confirmed>rpc_verified>delivered`, so one broadcast and no retry. The Agent reported `verified` with 12 of 12 checks.

**What went wrong:** the Provider that served P1 was the M1 Provider, started at 09:32 with the pre-H5 build and the default repo paths (`<REPO>/.proofmeter/provider.sqlite`). The H5-enabled Provider I started failed with `EADDRINUSE`, and the preparation only checked `/health`, which the old process answered. Consequences:
- The P1 audit has **no `settlementEvidence`**: P1 was verified through the RPC only, like M1. It was not H5-gated.
- The P1 quote is in `<REPO>/.proofmeter/provider.sqlite` (next to M1's), not in the demo Provider database.
- A read-only H5 check of the P1 transaction returns **`agree`** (block hash `0x9f4b2e48…ca63`). This is after-the-fact corroboration; P1 is **not** recorded as an H5-verified delivery.

**Fixed:** the old Provider was stopped, and an H5-enabled Provider (pid 44615, started 20:28) now owns port 8402. It has the demo databases open (`provider-aevum.sqlite`, `provider-disagreements-aevum.sqlite`, `ops-aevum.sqlite`), and `/health` reports `ledgerWriteFailures: 0`, which only appears when the ledger is configured.

### 12.1 Provider start check (required before every run)
`/health` alone is not enough. A stale process answers it identically. Check the listener and its files:
```zsh
P=$(lsof -nP -iTCP:8402 -sTCP:LISTEN -t); ps -o pid,lstart,command -p $P
lsof -p $P | grep '\.sqlite$'        # must list provider-aevum.sqlite, provider-disagreements-aevum.sqlite, ops-aevum.sqlite
curl -s http://127.0.0.1:8402/health   # must include "ledgerWriteFailures"
```
- Also make sure no older Provider, indexer or dashboard is running (`pgrep -fl 'provider-api/dist/server.js'` shows exactly one).
- Start the Provider in the foreground and watch for "Server listening". An `EADDRINUSE` error means a stale process owns the port.
- After a payment, confirm `settlementEvidence.explorer.status` is `agree` in the tool result. If it is absent, stop and investigate.

## 13. Scenario 3 (velocity enforcement) plan (executed; results in section 14)
State before the burst (read-only): P1–P4 delivered with H5 `agree`. `ownerSpent` 80,000, remaining 60,000 (exactly six payments), Vault 60,000, Codex generation 2 spent 30,000, Claude generation 3 spent 10,000. Velocity cap 30,000, half-life 120 s. The accumulator was 4,850 at 13:45:19 UTC and is decaying.

### 13.1 The contract's exact rule
`_decayedAccumulator() = acc × 2^(−(block.timestamp − lastUpdate) / halfLife)` (UD60x18 `exp2`, rounded down). `pay` allows a payment only if `decayed + amount ≤ baseVelocityCap`, evaluated at the **mined block's timestamp**. So a 10,000 payment is allowed while the decayed accumulator is ≤ 20,000. Time until the accumulator `A` falls to 20,000 is `120 × log2(A / 20,000)` s.

### 13.2 Sequence
P5, P6, P7 (Codex, 10,000 each) → **Claude attempt** (must revert `VelocityCapExceeded`, a simulation-only refusal) → P8 (Claude, after decay) → then P10, O8–O10 and P9 as in section 4.
- **Start the burst only from a low accumulator.** The three payments succeed only if the accumulator at P5 is ≤ about 1,900 (10 s gaps), 4,000 (20 s), 6,400 (30 s) or 9,100 (40 s). Recommended: start with ≤ 600, which the decay reaches at about 13:51:20 UTC (303 at 13:53:20, 152 at 13:55:20).
- **Window for the Claude attempt** (start 600, gap g between P5/P6/P7): the attempt is blocked for 64 s (g = 10), 54 s (20), 45 s (30), 36 s (40), 27 s (50) and 19 s (60) after the P7 block. The measured attempt latency after P7 is 19–29 s (H5 delivery about 8 s, switching terminal and typing "go" 10–20 s, quote and simulation about 1 s). So keep the gap **≤ 40 s**; at 60 s the window is too short.
- **P8** is allowed once the accumulator is ≤ 20,000 again (about 45 s after P7 at g = 30). After a payment lands near 29,700, the next one needs about 68 s of decay.
- **Measured latency (journal):** quote → signed about 2 s; mined at signing; confirmed about 2–4 s; with H5, delivered 10–12 s after the quote (6–8 s after confirmation). Without H5 it was 6 s.
- **Unintended payment risk:** if the attempt lands after the window closes, `pay_and_call` would actually pay 10,000. It takes the slot meant for P8, so the budget still holds, but the demonstration of the block is lost. The watcher shows the remaining window live.

### 13.3 Environments, both staged before the burst
- **Codex:** the session from P2 stays open (`--no-daemon`, live signing on), with MCP server pid 49437. Each payment still needs a separate "go". `maxAmountRaw` must be a JSON string.
- **Claude Code:** per-run files exist (`claude-mcp.json`, `claude-settings.json`, mode 0600, paths only). Launch with `claude --mcp-config … --strict-mcp-config --settings …` in a second terminal. Then give it the staged prompt that waits for "go".
- **Read-only watcher:** `~/.proofmeter/live/run/velocity-watch.sh` prints every 4 s: block, accumulator, seconds until 10,000 is allowed again, `ownerSpent`, and the simulated `pay` result for Claude and Codex. It logs JSONL to `~/.proofmeter/live/run/velocity-evidence-<ts>.jsonl` (mode 0600). It uses no keys: `eth_call` only.
- **Both MCP servers have live signing on at the same time during the burst.** Exit both and delete the per-run files afterwards.
- **Before every payment:** the Owner checks the watcher line (`Codex: OK` / the expected result), and approves each payment separately.

### 13.4 Verification of the blocked Claude attempt
- **Result:** the tool returns `VelocityCapExceeded` (not another policy error), with the meter block.
- **Chain, unchanged:** Claude's nonce (3), `ownerSpent`, the Vault balance, the Receipt and Transfer events, and Claude's session spent (10,000).
- **Claude journal:** the new row is pre-sign (`quoted`/`validated`/`simulated` then `rejected`), reason `VelocityCapExceeded`, with no tx hash and no `payment_attempts` row, so nothing was signed or broadcast.
- **Provider:** one new quote stays `issued`, never settled (the 402 quote is expected).
- **Dashboard and ledgers:** a blocked entry from off-chain telemetry ("No transaction broadcast — off-chain simulation"); both disagreement ledgers stay empty (a policy denial is not a disagreement).

### 13.5 Why the dashboard says "insufficient baseline"
Rule R1 (`packages/shared/src/summaries.ts`, demo profile): compare spend in the current window `[now−300 s, now)` with the average per-300-s spend over the baseline `[now−1200 s, now−300 s)`. It needs **at least 3 receipts of that session inside the baseline**, and a non-zero baseline. The exception fires at ratio ≥ 3.
- **Codex receipts (block time):** P2 13:14:03, P3 13:39:33, P4 13:42:17 (the 2026-11-23 receipts are far outside).
- **No evaluation time works:** the baseline can hold P3 and P4 (13:47:17–13:59:33 UTC) but never P2, so at most **2** of the 3 required. The dashboard reads "0 receipt(s)" when evaluated at 13:44, because the window excludes the most recent 5 minutes. A burst now would read "2 receipt(s) in baseline, need 3".
- **Consequence:** the on-chain behavior (three payments, the block, the retry) is unaffected, but the "Codex spent 3x its baseline rate" line will **not** appear. Nothing will be fabricated.
- **Options:**
  1. **Accept it (recommended).** The velocity gauge, the blocked timeline entry and the on-chain facts carry scenario 3.
  2. **Extend the budget:** a third Codex baseline payment inside the same 15-minute window needs a seventh payment (a higher `setOwnerCap` and another `deposit`, each its own Owner approval), and the whole burst would then have to finish by about 13:59:33. Not practical now.
  3. **Skip live scenario 5** (do it on local Anvil only) to free one payment. The baseline timing is still too tight.

## 14. Full demo results (executed 2026-11-27 to 2026-11-28)
The sanitized evidence is [`deployments/evidence/aevum-full-demo-evidence.json`](../deployments/evidence/aevum-full-demo-evidence.json): per-payment chain facts, the Owner transactions, the burst's watcher rows, and the known gaps. All ten demo payments and all Owner transactions were verified read-only against the chain.

| # | Payer | Scenario | Transaction | Block |
|---|---|---|---|---|
| P1 | Claude | 1 first purchase | `0xb3319295…fe5300` | 4,258,803 |
| P2–P4 | Codex | 2 shared budget, baselines | `0x1d860077…25228`, `0xa0b9277c…fac19`, `0x39ba9bdf…a6c9` | 4,261,631 / 4,263,142 / 4,263,304 |
| P5–P7 | Codex | 3 burst (18 s and 14 s gaps) | `0xb2ae2f2d…cc093`, `0xcb8df41b…28db0`, `0x4afff6f8…c49d` | 4,297,409 / 4,297,426 / 4,297,440 |
| P8 | Claude | 3 payment after decay | `0x3853d516…27121` | 4,297,619 |
| P10 | Claude | 5 lost acknowledgement | `0x68ee4092…7007d` | 4,300,703 |
| P9 | Codex | 4 after Claude revoked and Codex renewed | `0xa4c3b3f4…d8be4` | 4,302,150 |

In-demo Owner transactions: O8 `revokeSession(CLAUDE)` `0x9319c7b2…930f6`, O9 `revokeSession(CODEX)` `0xfafa327c…0957f`, O10 `createSession(CODEX, 10000, 10000, …)` → generation 3 `0x65683feb…7acb4`.

**Final state (block 4,302,190):** `ownerSpent` 140,000 = `ownerCap`, Vault 0, payee 140,000, Owner 60,000. Claude generation 3 spent 30,000 and revoked; Codex generation 3 spent 10,000 of 10,000. A further payment is blocked by all three limits. Every payment has exactly one `Receipt` and one `Transfer`, and every sender nonce advanced by one per payment.

**H5 evidence:** P2–P10 were delivered with `settlementEvidence … agree` (33 fields, RPC recheck done, chain identity `not_independently_verified`). A post-hoc explorer check of every payment, including M1 and P1, also returns `agree`.

**What the scenarios showed**
- **Scenario 3:** P5–P7 raised the accumulator to about 27,062 raw. From block timestamp 1795821529, Claude's chain simulation reverted `VelocityCapExceeded` (observer log). P8 then succeeded after decay.
- **Scenario 5:** the upstream accepted P10 and its acknowledgement was dropped. The journal went `signed > broadcast_unknown`, with one attempt and no second signature or broadcast. After a restart, startup reconciliation did not deliver it. `recover_payment` with the original requestId and txHash delivered it, with a `receipt_by_original_tx_hash` recovery record, and both disagreement ledgers stayed empty.
- **Scenario 4:** Codex paid (P9) after Claude was revoked and Codex's generation 3 was created.

**Known gaps (not hidden)**
1. **P1** was delivered by the stale pre-H5 Provider, so its audit has no `settlementEvidence`. The post-hoc check agrees, but it is not an H5-gated delivery.
2. **Scenario 3 has no captured Claude `pay_and_call` refusal.** The attempt window (about 20 s) passed before the Claude instruction was sent. Only chain simulations (the watcher log) show `VelocityCapExceeded`. This was accepted by the Owner.
3. **P10's proxy counters were not captured:** the proxy's stats file was deleted before the proxy was stopped. The one-broadcast conclusion rests on the chain (one transaction, nonce 4 → 5), the single journal attempt and the recovery record.
4. **No "3x baseline" exception:** rule R1 needs at least 3 receipts in the baseline window; Codex had 2. The dashboard read "insufficient baseline", and nothing was fabricated.
5. **The dashboard summary "Codex continued paying after Claude was revoked"** did not appear for P9.
6. **The live demo took longer than planned,** and several live attempts failed safely and were corrected: an out-of-gas O4 attempt, a Provider that stopped twice, and a Codex argument type error. None of them moved funds.

