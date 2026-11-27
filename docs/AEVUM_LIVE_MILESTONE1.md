# Aevum Live Payment — Milestone 1

**Status (2026-11-27): M1 limited live payment — PASS.** One Claude payment of 10,000 raw was signed by the keystore Session Signer and settled on Aevum in tx [`0xc50573fd…4ee9`](https://explorer-test.qday.info/tx/0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9) (block 4,220,308). Verification was **RPC-only**: the Provider's on-chain verification, the Agent's independent verification and the script's receipt re-read all passed. There was no explorer corroboration: H5 and H6 are still pending and remain required for the full demo. Results are in §6. Sections 2–3 keep the **2026-11-24** preflight and the approved plan as the historical record.

**Revised gate for this milestone.** Required before the first limited live purchase: H1, H3, H4 (implemented) and H2 (fresh pre-sign chain/vault/deployment/signer checks, merged in #16). H5 (RPC/explorer cross-verification) and H6 (disagreement ledger, timeout demo) are **not** prerequisites for this one purchase, but remain required for the full demo. The first purchase keeps the existing Provider on-chain RPC verification, the Agent's independent verification and the delivery-integrity checks; it has no explorer corroboration.

Scope after both gates pass: the approved Owner setup transactions and **one** Claude payment. Required harness controls must be implemented and tested first. Codex and the full demo need separate authorization; each live payment still needs separate explicit approval.

## 1. Agent Session Signer (keystore)

`packages/mcp-server/src/keystore-signer.ts`, enabled with `PROOFMETER_SIGNER=keystore`.

| Property | Enforcement |
|---|---|
| Keys | One Agent Session Key per MCP process, from an encrypted V3 keystore: the format `cast wallet new/import` writes, scrypt or pbkdf2 with aes-128-ctr. Decrypted with Node's built-in crypto; no new dependencies. |
| Never the Owner | Refuses to load if the key's address is the vault's on-chain `owner()`, the recorded Owner `0x2C58…C716`, or the faucet `0x3dCe…d8aE`. The address must also equal `PROOFMETER_SESSION_ADDRESS`. |
| Secrets | Only **file paths** are configured, never a key or password variable. Both files must be absolute paths, outside the working directory, and mode `600`. Errors are fixed strings that never contain the password, key or file contents. The signer object exposes `kind`, `address`, `account` and `assertChainAllowed`, and nothing else. |
| What it signs | Only `PolicyVault.pay`, where every condition holds: the EIP-155 chain id equals the configured chain; `to` is the configured vault; value is 0; the calldata decodes as `pay`; the amount is 1..`PROOFMETER_MAX_PAYMENT_RAW` (default 10,000); the attestation is zero and the signature empty (**tier 0 only**); gas × price ≤ `PROOFMETER_MAX_FEE_WEI` (default 0.002 tQDAY). EIP-4844 and EIP-7702 types are refused, as is any non-empty `authorizationList` or blob field. Viem sets an empty `authorizationList` key on ordinary legacy transactions, so an empty one is accepted. |
| What it refuses | Message signing, typed-data signing, any other contract or function, token transfers and approvals, and native transfers. |
| Live gate | On 44005 the signer loads but **refuses to sign** unless `PROOFMETER_ENABLE_LIVE_SIGNING=44005`. Default: disabled. |

**Tests (local, ephemeral keys only): 27 in `tests/integration/test/keystore-signer.test.ts`.**
- 12 policy refusal cases, plus one acceptance case.
- scrypt and pbkdf2 decryption; wrong password; file-mode, relative-path and forbidden-directory refusals; Owner and address-mismatch refusals.
- Message and typed-data refusals; the 44005 gate.
- On Anvil: a real HTTP 402 → keystore signer → `pay` → verified receipt.
- An attempted approve, revoke or native transfer is refused, and the nonce stays unchanged.
- The real MCP stdio server is driven by `scripts/claude-purchase.ts`, and the evidence file is checked.

**Remaining exposure, stated plainly.** The MCP server runs as your OS user, so any process of that user, including an AI runtime with shell access, could in principle read the keystore and the password file. The signer stops the runtime from *getting* the key through MCP. It cannot stop a same-user process from reading files. Mitigations:
1. Keep both files outside the repository. The signer enforces this for its working directory.
2. Add Claude Code deny rules (below).
3. The real bound is on-chain: this session key can spend at most its `sessionCap` (10,000 raw = 0.01 tUSD8 for M1's generation 2; 60,000 in the full-demo plan) at 10,000 per payment, only on the demo service, and the Owner can revoke it at any time.

## 2. Read-only preflight (2026-11-24, historical)

Command: `pnpm --filter @proofmeter/integration-tests preflight:aevum`. It uses `eth_call`, `eth_getCode`, `eth_getBalance` and block reads only, with no wallet client and no key. All 11 checks passed:

| Check | Result |
|---|---|
| Chain | `eth_chainId` = 44005; block 3,960,920 |
| ServiceRegistry bytecode | 1,440 bytes, matches the local build (immutables masked) |
| PolicyVault bytecode | 13,585 bytes, matches the local build (immutables masked) |
| tUSD8 | Code present, 6 decimals |
| Vault wiring | `owner()` = `0x2C58AfB04FD526618F06006C39EE5923b546C716`; `token()` and `registry()` as deployed |
| Tier 0 only | `attestor` = 0x0, `maxTier` = 0 |
| Demo service | Active; provider `0x7736…266A`; payee `0xf598…4346`; price 10,000; version 1 |
| Provider HTTP 402 | Status 402; requirement on chain 44005, the vault, amount 10,000, version 1 |

### Live state

| Item | Value (raw, 6 dp) |
|---|---|
| `ownerCap` / `ownerSpent` | 30,000 / 30,000. **Headroom 0** |
| Vault tUSD8 | 20,000 |
| Owner tUSD8 / allowance to vault | 50,000 / 0 |
| Payee tUSD8 | 30,000 |
| Velocity | 100,000 per 3,600 s; accumulator ≈ 0 (fully decayed) |
| tQDAY (gas) | Owner 0.0461, Claude 0.0098, Codex 0.0097 |
| Claude `0xaFF4…9eCA` | Generation 1, **revoked**, 10,000 / 30,000 spent |
| Codex `0xEbE5…C33F` | Generation 1, active, 20,000 / 30,000 spent, expiry 1796026502 (2026-11-30 08:15 UTC) |
| Simulated Claude `pay` | Reverts **`SessionRevoked`** (expected) |
| MCP signer env (this shell) | Not configured. Live signing disabled |

**Blockers for a Claude payment today:** Claude is revoked, and owner-cap headroom is 0.

## 3. Approved Owner transaction plan for the first purchase (approved; executed 2026-11-27, see §6)

**Approved order (2026-11-26):** 1. `revokeSession(CODEX)`, 2. `setOwnerCap(40000)`, 3. `createSession(CLAUDE, 10000, 10000, EXPIRY, [SVC])`. All amounts are raw units with 6 decimals. Approving the plan does not authorize execution. Each transaction is sent by the Owner only after a fresh read-only preflight confirms the state below is still current.

**Do not execute:** `setVelocity`, `approve`, `deposit`, or any payment transaction. The vault already holds 20,000, and the current velocity setting (100,000 per 3,600 s, accumulator ≈ 0) admits a 10,000 payment. Velocity is not changed, so **the first purchase does not demonstrate velocity enforcement**; that belongs to the full demo.

Revoking Codex first makes sure the single 10,000 of owner headroom can only go to Claude.

Run by the Owner from their own terminal: `--account pm-owner --rpc-url https://rpc-test.qday.info --legacy`, type 0, 1 gwei. All three were checked from the Owner address with read-only `eth_estimateGas` on 2026-11-25 (block ≈ 4,091,304).

```bash
export R=https://rpc-test.qday.info
export V=0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0   # PolicyVault
export CLAUDE=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA
export CODEX=0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F
export SVC=0x9bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
export EXPIRY=1797033600   # 2026-12-12 00:00:00 UTC
```

| # | Call | Gas (est.) | Expected post-state |
|---|---|---|---|
| 1 | `revokeSession(CODEX)` | 28,932 | Codex generation 1 revoked (was active until 2026-11-30 08:15 UTC; spent 20,000/30,000); event `SessionKeyRevoked` |
| 2 | `setOwnerCap(40000)` | 29,805 | `ownerCap` 40,000; `ownerSpent` 30,000; **headroom 10,000 = exactly one payment** |
| 3 | `createSession(CLAUDE, 10000, 10000, 1797033600, [SVC])` | 67,626 | Claude **generation 2**: perTxCap 10,000, **sessionCap 10,000**, spent 0, revoked false, only SVC allowed |

Calldata:
```
1  0x1fa5d6a4000000000000000000000000ebe5ce4c139262cc6743cf0ed686744d9edac33f
2  0xca4001260000000000000000000000000000000000000000000000000000000000009c40
3  0xe83e7c23000000000000000000000000aff4162a12273309944e3a9e018b9e3e1c269eca00000000000000000000000000000000000000000000000000000000000027100000000000000000000000000000000000000000000000000000000000002710000000000000000000000000000000000000000000000000000000006b1c8e8000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000019bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
```

Commands:
```bash
cast send $V "revokeSession(address)" $CODEX --account pm-owner --rpc-url $R --legacy                       # 1
cast send $V "setOwnerCap(uint256)" 40000 --account pm-owner --rpc-url $R --legacy                          # 2
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CLAUDE 10000 10000 $EXPIRY "[$SVC]" \
  --account pm-owner --rpc-url $R --legacy                                                                    # O5
```

In total 28,932 + 29,805 + 67,626 = 126,363 gas, about 0.000126 tQDAY at 1 gwei (re-estimated 2026-11-26, block 4,131,796; unchanged). After O5, rerun `preflight:aevum`. Expected: Claude `canPayNow: true` and `claudePaySimulation: would succeed`.

**Resulting bounds.** The Claude key can make exactly one 10,000 payment, by both its session cap and the owner cap, and only to the demo service. A second payment would revert `SessionCapExceeded` and `OwnerCapExceeded`.

**Shared-headroom caveat (pre-M1).** Codex generation 1 was still active, with 10,000 of its own session cap left. A Codex payment could therefore have consumed the single 10,000 of Owner headroom before Claude paid. The plan revoked Codex first (step 1), and that was executed.

### Later: full-demo configuration (separate authorization, not M1)

For the nine-payment velocity scenario after M1:

| Step | Call |
|---|---|
| Funding | The Owner will transfer 0.10 tUSD8 (100,000 raw) from the faucet wallet to `pm-owner` before full-demo preparation (outside this repo; not part of this milestone) |
| Approve, deposit | Post-M1 the vault holds 10,000 and the Owner 50,000 (150,000 after the faucet transfer). Nine payments need a vault balance ≥ 90,000, so `approve(V, 80000)`, then `deposit(80000)`. **Budget gap:** the nine payments cover scenarios 1–4 only; a live scenario 5 (timeout) needs a tenth (see [DEMO_RUNBOOK Part B](DEMO_RUNBOOK.md)) |
| Owner cap | `setOwnerCap(130000)`: ownerSpent 40,000 after M1, plus 90,000 headroom |
| Velocity | `setVelocity(30000, 120)`: **30,000 raw per 120 s**, the full-demo configuration |
| Claude | Generation 2 will have spent its 10,000 cap. Revoke, then `createSession(CLAUDE, 10000, 60000, expiry, [SVC])` → generation 3 |
| Codex | Already revoked by M1 step 1, so only `createSession(CODEX, 10000, 60000, expiry, [SVC])` → generation 2 |

Exact calldata will be produced from a fresh preflight at that time.

## 4. First Claude purchase (executed 2026-11-27 via route (a), see §6)

Path for the first purchase (H1–H4 + H2): MCP `pay_and_call` → Provider HTTP 402 → fresh H2 pre-sign check (chain 44005, pinned vault, runtime code, signer) → keystore SessionSigner (`pm-claude`) → `PolicyVault.pay` on Aevum → confirmation/reconciliation by original requestId and Receipt → Provider verifies Receipt/Transfer through the configured RPC (explorer cross-check is H5, after this purchase) → resource delivered → Agent independently verifies audit JSON. Any timeout with an ambiguous outcome remains pending; it never triggers a second payment.

**One-time signer setup (Owner terminal, not through an AI runtime).** This writes the `pm-claude` keystore password into a private file outside the repository. Type it at the hidden prompt; it never appears in shell history.
```bash
mkdir -p ~/.proofmeter/secrets && chmod 700 ~/.proofmeter/secrets
```

Then write the password with the prompt syntax for **your** shell. The bash form fails in zsh, the macOS default, with `read: -p: no coprocess`. It still writes an **empty** file in that case, so rerun with the right form:
```zsh
# zsh (macOS default)
( umask 077; IFS= read -rs "?pm-claude keystore password: " P; echo; printf '%s\n' "$P" > ~/.proofmeter/secrets/pm-claude.password; unset P )
```
```bash
# bash
( umask 077; IFS= read -rs -p "pm-claude keystore password: " P; echo; printf '%s\n' "$P" > ~/.proofmeter/secrets/pm-claude.password; unset P )
```

**Owner-only file checks (Owner terminal).** Foundry creates keystores `0644` inside a `0755` folder, and the signer refuses any keystore or password file that the group or others can read. Before the first run:
```bash
chmod 700 ~/.foundry/keystores && chmod 600 ~/.foundry/keystores/pm-claude
ls -l ~/.foundry/keystores/pm-claude ~/.proofmeter/secrets/pm-claude.password
cast wallet address --keystore ~/.foundry/keystores/pm-claude --password-file ~/.proofmeter/secrets/pm-claude.password
```
- Both files must show `-rw-------`.
- The last command must print `0xaFF4162a12273309944E3a9E018b9e3E1c269eCA`. A `Mac Mismatch` error means the file does not hold the keystore password; rewrite it.
- Interactive zsh does not treat `#` as a comment unless `setopt interactivecomments` is on, so do not paste trailing comments.
- These checks read the secrets with Foundry in the Owner's own terminal. An AI runtime must never run them.

Add these deny rules to `~/.claude/settings.json` under `permissions.deny`:
- `"Read(~/.foundry/keystores/**)"`
- `"Read(~/.proofmeter/secrets/**)"`

Shell access cannot be fenced off completely by path rules, so keep Bash prompts on, and do not auto-approve, while the signer is configured.

**Run (after approval of the payment itself).** Terminal 1 starts the provider (read-only):
```bash
pnpm build && node packages/provider-api/dist/server.js
```

**Pinned MCP database (required before either MCP process starts).** The Claude session's live journal is fixed to one absolute path:

```
$HOME/.proofmeter/live/mcp-claude-aevum.sqlite
```

The first live run binds the Claude session key to the `MCP_DB` it starts with, permanently (`~/.proofmeter/sessions/<address>.json`). Without `MCP_DB` the server falls back to `.proofmeter/mcp-claude.sqlite` relative to its working directory, so route (a) and route (b) could silently use different journals and lose pending-payment reconciliation. Therefore:

- **Do not start the MCP server by either route until `MCP_DB` is exported as the absolute path above.** Never use a relative path or the default.
- Route (a) and route (b) must use **exactly** this path. Never point Claude at a second database for the same session key.
- Create the directory once, private to the Owner, from the Owner terminal:
  ```bash
  ( umask 077; mkdir -p "$HOME/.proofmeter/live" ) && chmod 700 "$HOME/.proofmeter/live"
  ```
  Start the MCP process with `umask 077` in effect, so the SQLite file and its `-wal`/`-shm` siblings are created `0600`. Check with `ls -la ~/.proofmeter/live` (directory `drwx------`, files `-rw-------`).

Terminal 2 configures the signer and the pinned database:
```bash
umask 077
export MCP_DB="$HOME/.proofmeter/live/mcp-claude-aevum.sqlite"
export PROOFMETER_RUNTIME=claude PROOFMETER_SESSION_ADDRESS=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA
export PROOFMETER_SIGNER=keystore PROOFMETER_KEYSTORE_PATH=$HOME/.foundry/keystores/pm-claude
export PROOFMETER_KEYSTORE_PASSWORD_FILE=$HOME/.proofmeter/secrets/pm-claude.password
export PROOFMETER_ENABLE_LIVE_SIGNING=44005
```

Then use **either** route. They run the same MCP server and signer, but they are different clients:
- (a) **Scripted MCP client** (`scripts/claude-purchase.ts`). It drives the server over stdio with a fixed `pay_and_call`, then re-reads the receipt and writes evidence. No language model is involved. **This is the route M1 used.**
  ```bash
  pnpm --filter @proofmeter/integration-tests purchase:claude -- --confirm-live-payment --expect-generation 2
  ```
- (b) **Claude Code** as the MCP client: the model decides to call the tool. Not yet exercised live. Register the same server in Claude Code with the same environment, **including `MCP_DB` set to the absolute path above** (write it out in full in the MCP server `env`; `$HOME` is not expanded there), and have Claude call `pay_and_call {"resource":"/v1/market-data/ETH","maxAmountRaw":"10000"}`.

Route (a) passes the MCP child **only an explicit environment allowlist**: `PATH`, `HOME`, the `PROOFMETER_*` signer, network and provider settings, `MCP_DB` and `OPS_DB`. Everything else in the parent shell is dropped, including cloud credentials, tokens, `NODE_OPTIONS` and API keys (`scripts/child-env.ts`). `MCP_DB` is on that allowlist, so the exported pinned path reaches the child unchanged; if it is unset the child would fall back to the relative default, which this runbook forbids.

After the Agent's own verification, route (a) re-reads the transaction receipt independently. The explorer cross-check (H5) is deferred until after this first limited purchase, so the explorer row below is recorded for information only, not as a delivery gate. **The purchase fails closed and does not deliver the resource unless all of the other assertions hold:**

| Assertion | Expected |
|---|---|
| Receipt status | `success` |
| Transaction `to` | PolicyVault `0xc94a…47A0` |
| `Receipt` events from the vault | Exactly 1, emitted by the PolicyVault |
| Explorer cross-check (H5, deferred) | Not a gate for this purchase; recorded afterwards for information |
| `session` | `0xaFF4…9eCA` (Claude) |
| `requestId` | The requestId in the provider's audit |
| `serviceId` | `0x9bba…a3c0` (demo service) |
| `amount` | 10,000 |
| `sessionGeneration` | 2 |

It writes `.proofmeter/evidence/claude-payment-<tx>.json` (gitignored). The file contains the transaction hash, the explorer link, the agent verification, every assertion with its expected and actual value and a pass/FAIL verdict, the delivered resource, and the `proofmeter.audit/v1` JSON.

Expected post-state after the payment:
- `ownerSpent` 40,000 = `ownerCap` (headroom 0)
- vault 10,000; payee 40,000
- Claude generation 2 spent 10,000 = sessionCap
- accumulator ≈ 10,000

## 5. Approval checklist

**Harness gate:** H1, H3, H4 and H2 must be implemented and their local tests must pass before this purchase; H5/H6 follow it. A timeout or missing RPC response is not proof that a payment failed; the original requestId and Receipt must be reconciled before any retry. No live resource is delivered while the RPC evidence is unresolved; the RPC/explorer agreement gate arrives with H5.


**Owner, please approve explicitly:**
- [ ] 1 `revokeSession(CODEX)`
- [ ] 2 `setOwnerCap(40000)`
- [ ] 3 `createSession(CLAUDE, 10000, 10000, 1797033600, [SVC])`
- [ ] `MCP_DB` exported as `$HOME/.proofmeter/live/mcp-claude-aevum.sqlite` (directory `0700`, `umask 077`) before any MCP process starts
- [ ] One Claude payment of 10,000 raw via route (a) or (b)

Not part of M1: approve, deposit, the velocity change, any other Codex action, and the full-demo configuration.

**Recovery timing.** H4 treats a reverted payment as retryable only after its block is final. Aevum's `finalized` tag lagged latest by about 4,470 blocks (≈ 75 minutes) on 2026-11-25, so recovery from a reverted payment may take about 75 minutes. A pending or ambiguous payment is never retried with a new requestId in the meantime.

## 6. M1 result (executed 2026-11-27): PASS

Route (a), the scripted MCP client, was used. Claude Code (route b) has not made a live payment. This was a **normal** payment: the broadcast was acknowledged and the receipt arrived. H4's timeout recovery path (lost acknowledgement → reconcile by requestId and receipt → no resend) was **not** exercised live; it is verified on local Anvil only and is scenario 5 of the full demo.

The sanitized record is committed at [`deployments/evidence/aevum-m1-claude-payment.json`](../deployments/evidence/aevum-m1-claude-payment.json). It mixes two kinds of evidence:
- **Public on-chain evidence**, re-checkable by anyone from the chain: the transaction, its receipt, the vault `Receipt` event, the vault→payee tUSD8 `Transfer`, and the vault and session state before and after.
- **Off-chain records**, reproducible only from this run's outputs: the Agent's and Provider's verification results, the script's assertion verdicts, and the Provider's delivery metadata (quote time, delivery time, content SHA-256). The delivered body is the deterministic demo fixture. The Provider self-reports these records; they are not anchored on-chain.

It contains no local paths, keys, passwords or journal contents. The local evidence file, the live MCP journal and the session binding stay outside git.

| Transaction | Hash | Block | Gas used |
|---|---|---|---|
| 1 `revokeSession(CODEX)` | `0x00cb29c7…dd50a` | 4,164,058 | 28,932 |
| 2 `setOwnerCap(40000)` | `0xce4ca178…858b6` | 4,171,007 | 29,805 |
| 3 `createSession(CLAUDE, 10000, 10000, 1797033600, [SVC])` | `0xa9f79258…6021e` | 4,171,061 | 62,826 (estimate 67,626) |
| Claude `pay` (10,000 raw) | `0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9` | 4,220,308 | 155,272 |

Owner setup used 121,563 gas, about 0.000122 tQDAY. The payment cost Claude 0.000155 tQDAY. All transactions were type 0 at 1 gwei.

**Verification (RPC only):**
- **Agent:** `verified`, the content hash matches.
- **Provider:** all 12 checks `ok`. These include `session_is_sender`, a matching vault→payee transfer, and `request_id_unclaimed`.
- **Script re-read:** all 9 assertions `pass`: status, `to`, a single vault `Receipt`, the emitter, session, requestId, serviceId, amount 10,000 and generation 2.
- **Explorer cross-check:** not performed (H5).

| State | Before (block 4,173,700) | After (block 4,220,329) |
|---|---|---|
| `ownerSpent` / `ownerCap` | 30,000 / 40,000 | 40,000 / 40,000 (headroom 0) |
| Vault / payee tUSD8 | 20,000 / 30,000 | 10,000 / 40,000 |
| Claude gen 2 spent / cap | 0 / 10,000 | 10,000 / 10,000 |
| Velocity accumulator | 0 | ≈ 9,958 (10,000, decaying, half-life 3,600 s) |
| Simulated next `pay` | would succeed | reverts `SessionCapExceeded` |

**Two attempts failed closed before signing,** and the chain confirmed nothing was signed:
1. The keystore was `0644`: "keystore file must not be readable by group or others".
2. The password file did not match the keystore: "keystore decryption failed". It had been written by the bash prompt under zsh.

Both are covered in §4. The first failed run had already bound the Claude session to the pinned `MCP_DB`, as designed.

**Preflight correction.** After M1 the preflight still reported Claude `canPayNow: true` while the simulated `pay` reverted. Readiness is now a reporting approximation of the vault's pre-effect checks, valid under the M1 assumptions (tier 0, registry price and version). It is not a full implementation of checks 1–13; the checks it leaves to other places are listed in `tests/integration/src/payment-readiness.ts`. Every preflight read and the simulated `pay` are pinned to one block, with the same service, price and version. The new `readiness_matches_simulation` check fails if the two disagree, or if the simulation fails for any reason other than a decoded revert. Any failed check makes the preflight exit nonzero. At block 4,222,922 it reports Claude `canPayNow: false` with blockers `SessionCapExceeded, OwnerCapExceeded`, matching the simulation.

**Still open:** H5 (RPC/explorer cross-verification), H6 (disagreement ledger, timeout demo), a live route (b) Claude Code payment, and the full five-scenario demo. M1 does not complete scenario 1 of the full demo.
