# Aevum Live Payment — Milestone 1

**Status: waiting for Owner approval.** Nothing in this document has been signed or broadcast. The read-only preflight ran on 2026-11-24 (block 3,960,920). The Owner setup transactions and the first Claude payment below are a **plan**.

Scope after approval: the approved Owner setup transactions and **one** Claude payment. Codex and the full demo need separate authorization.

## 1. Agent Session Signer (keystore)

`packages/mcp-server/src/keystore-signer.ts`, enabled with `PROOFMETER_SIGNER=keystore`.

| Property | Enforcement |
|---|---|
| Keys | One Agent Session Key per MCP process, from an encrypted V3 keystore: the format `cast wallet new/import` writes, scrypt or pbkdf2 with aes-128-ctr. Decrypted with Node's built-in crypto; no new dependencies. |
| Never the Owner | Refuses to load if the key's address is the vault's on-chain `owner()`, the recorded Owner `0x2C58…C716`, or the faucet `0x3dCe…d8aE`. The address must also equal `PROOFMETER_SESSION_ADDRESS`. |
| Secrets | Only **file paths** are configured, never a key or password variable. Both files must be absolute paths, outside the working directory, and mode `600`. Errors are fixed strings that never contain the password, key or file contents. The signer object exposes `kind`, `address`, `account` and `assertChainAllowed`, and nothing else. |
| What it signs | Only `PolicyVault.pay`, where every condition holds: the EIP-155 chain id equals the configured chain; `to` is the configured vault; value is 0; the calldata decodes as `pay`; the amount is 1..`PROOFMETER_MAX_PAYMENT_RAW` (default 10,000); the attestation is zero and the signature empty (**tier 0 only**); gas × price ≤ `PROOFMETER_MAX_FEE_WEI` (default 0.002 tQDAY). EIP-4844 and EIP-7702 transactions are refused. |
| What it refuses | Message signing, typed-data signing, any other contract or function, token transfers and approvals, and native transfers. |
| Live gate | On 44005 the signer loads but **refuses to sign** unless `PROOFMETER_ENABLE_LIVE_SIGNING=44005`. Default: disabled. |

**Tests (local, ephemeral keys only): 22 in `tests/integration/test/keystore-signer.test.ts`.**
- 12 policy refusal cases, plus one acceptance case.
- scrypt and pbkdf2 decryption; wrong password; file-mode, relative-path and forbidden-directory refusals; Owner and address-mismatch refusals.
- Message and typed-data refusals; the 44005 gate.
- On Anvil: a real HTTP 402 → keystore signer → `pay` → verified receipt.
- An attempted approve, revoke or native transfer is refused, and the nonce stays unchanged.
- The real MCP stdio server is driven by `scripts/claude-purchase.ts`, and the evidence file is checked.

**Remaining exposure, stated plainly.** The MCP server runs as your OS user, so any process of that user, including an AI runtime with shell access, could in principle read the keystore and the password file. The signer stops the runtime from *getting* the key through MCP. It cannot stop a same-user process from reading files. Mitigations:
1. Keep both files outside the repository. The signer enforces this for its working directory.
2. Add Claude Code deny rules (below).
3. The real bound is on-chain: this session key can spend at most its `sessionCap` (60,000 raw = 0.06 tUSD8) at 10,000 per payment, only on the demo service, and the Owner can revoke it at any time.

## 2. Read-only preflight (executed)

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

## 3. Owner transaction plan (exact, not executed)

Run by the Owner from their own terminal, with legacy (type 0) transactions at 1 gwei: `--account pm-owner --rpc-url https://rpc-test.qday.info --legacy`. Each row was checked from the Owner address with read-only `eth_estimateGas` on 2026-11-24, except where it depends on an earlier step.

```bash
export R=https://rpc-test.qday.info
export T=0x456569838f1d43009A91ebA4263147Afd7233483   # tUSD8
export V=0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0   # PolicyVault
export CLAUDE=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA
export CODEX=0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F
export SVC=0x9bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
export EXPIRY=1797033600   # 2026-12-12 00:00:00 UTC (covers Dec 10 submission + Dec 11 buffer)
```

| # | To | Call | Calldata | Gas (est.) | Expected post-state |
|---|---|---|---|---|---|
| O1 | tUSD8 `T` | `approve(V, 50000)` | `0x095ea7b3…c350` | 55,951 | `allowance(owner, V)` = 50,000 |
| O2 | Vault `V` | `deposit(50000)` | `0xb6b55f25…c350` | needs O1. The estimate reverts "exceeds allowance" until O1 is mined | Vault 70,000; Owner 0; allowance 0 |
| O3 | Vault | `setOwnerCap(120000)` | `0xca400126…01d4c0` | 29,817 | `ownerCap` 120,000; headroom 90,000. Funded 70,000 after O2 |
| O4 | Vault | `setVelocity(30000, 120)` | `0x54ba23b5…7530…78` | 46,698 | `baseVelocityCap` 30,000, `halfLife` 120. Accumulator checkpointed (≈ 0) |
| O5 | Vault | `createSession(CLAUDE, 10000, 60000, 1797033600, [SVC])` | `0xe83e7c23…` (full below) | 67,626 | Claude generation **2**: perTxCap 10,000, sessionCap 60,000, spent 0, revoked false, SVC allowed |
| O6 *(Codex, not needed for M1)* | Vault | `revokeSession(CODEX)` | `0x1fa5d6a4…ebe5ce4c139262cc6743cf0ed686744d9edac33f` | 28,932 | Codex generation 1 revoked |
| O7 *(Codex, not needed for M1)* | Vault | `createSession(CODEX, 10000, 60000, 1797033600, [SVC])` | `0xe83e7c23…` (full below) | needs O6. Today it reverts `SessionStillActive` (`0x2820e13f`) | Codex generation 2, spent 0 |

**Total for O1–O5:** about 260k gas, about 0.00026 tQDAY. The Owner holds 0.046.

**Minimum for one Claude payment:** O3 and O5. The vault already holds 20,000, so O1, O2 and O4 are not strictly required. They set up the demo configuration.

**Funding note:** the full nine-payment velocity scenario needs vault ≥ 90,000. After O2 the vault holds 70,000, so the Codex phase later needs 20,000 more tUSD8 from the Owner's own funding source.

Full calldata:
```
O1 0x095ea7b3000000000000000000000000c94a9a0ceda9e43ffbc686b5212db74791d847a0000000000000000000000000000000000000000000000000000000000000c350
O2 0xb6b55f25000000000000000000000000000000000000000000000000000000000000c350
O3 0xca400126000000000000000000000000000000000000000000000000000000000001d4c0
O4 0x54ba23b500000000000000000000000000000000000000000000000000000000000075300000000000000000000000000000000000000000000000000000000000000078
O5 0xe83e7c23000000000000000000000000aff4162a12273309944e3a9e018b9e3e1c269eca0000000000000000000000000000000000000000000000000000000000002710000000000000000000000000000000000000000000000000000000000000ea60000000000000000000000000000000000000000000000000000000006b1c8e8000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000019bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
O6 0x1fa5d6a4000000000000000000000000ebe5ce4c139262cc6743cf0ed686744d9edac33f
O7 0xe83e7c23000000000000000000000000ebe5ce4c139262cc6743cf0ed686744d9edac33f0000000000000000000000000000000000000000000000000000000000002710000000000000000000000000000000000000000000000000000000000000ea60000000000000000000000000000000000000000000000000000000006b1c8e8000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000019bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
```

Commands:
```bash
cast send $T "approve(address,uint256)" $V 50000 --account pm-owner --rpc-url $R --legacy                     # O1
cast send $V "deposit(uint256)" 50000 --account pm-owner --rpc-url $R --legacy                               # O2
cast send $V "setOwnerCap(uint256)" 120000 --account pm-owner --rpc-url $R --legacy                          # O3
cast send $V "setVelocity(uint256,uint256)" 30000 120 --account pm-owner --rpc-url $R --legacy               # O4
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CLAUDE 10000 60000 $EXPIRY "[$SVC]" \
  --account pm-owner --rpc-url $R --legacy                                                                    # O5
```
After O5, rerun the preflight. Expected: Claude `canPayNow: true` and `claudePaySimulation: would succeed`.

## 4. First Claude purchase (prepared, not executed)

Path: MCP `pay_and_call` → Provider HTTP 402 → keystore SessionSigner (`pm-claude`) → `PolicyVault.pay` on Aevum → the agent verifies the Receipt (11 chain checks, plus the provider's `request_id_unclaimed`) → resource delivered → audit JSON.

**One-time signer setup (Owner terminal, not through an AI runtime).** This writes the `pm-claude` keystore password into a private file outside the repository. Type it at the hidden prompt; it never appears in shell history.
```bash
mkdir -p ~/.proofmeter/secrets && chmod 700 ~/.proofmeter/secrets
( umask 077; IFS= read -rs -p "pm-claude keystore password: " P; echo; printf '%s\n' "$P" > ~/.proofmeter/secrets/pm-claude.password; unset P )
```

Add these deny rules to `~/.claude/settings.json` under `permissions.deny`:
- `"Read(~/.foundry/keystores/**)"`
- `"Read(~/.proofmeter/secrets/**)"`

Shell access cannot be fenced off completely by path rules, so keep Bash prompts on, and do not auto-approve, while the signer is configured.

**Run (after approval of the payment itself).** Terminal 1 starts the provider (read-only):
```bash
pnpm build && node packages/provider-api/dist/server.js
```

Terminal 2 configures the signer:
```bash
export PROOFMETER_RUNTIME=claude PROOFMETER_SESSION_ADDRESS=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA
export PROOFMETER_SIGNER=keystore PROOFMETER_KEYSTORE_PATH=$HOME/.foundry/keystores/pm-claude
export PROOFMETER_KEYSTORE_PASSWORD_FILE=$HOME/.proofmeter/secrets/pm-claude.password
export PROOFMETER_ENABLE_LIVE_SIGNING=44005
```

Then use **either** route:
- (a) Drive the MCP server and capture evidence:
  ```bash
  pnpm --filter @proofmeter/integration-tests purchase:claude -- --confirm-live-payment
  ```
- (b) Register the same server in Claude Code (env as above) and have Claude call `pay_and_call {"resource":"/v1/market-data/ETH","maxAmountRaw":"10000"}`.

Route (a) writes `.proofmeter/evidence/claude-payment-<tx>.json` (gitignored). It contains:
- the transaction hash and explorer link;
- the agent's verification;
- an independent read-only re-check (receipt status, `Receipt` event, session, requestId, amount, generation);
- the delivered resource;
- the full `proofmeter.audit/v1` JSON.

Expected post-state: `ownerSpent` 40,000; vault 60,000 (or 10,000 if O2 is skipped); payee 40,000; Claude spent 10,000 at generation 2; accumulator ≈ 10,000.

## 5. Approval checklist

**Owner, please approve explicitly:**
- [ ] O1 `approve(V, 50000)`
- [ ] O2 `deposit(50000)`
- [ ] O3 `setOwnerCap(120000)`
- [ ] O4 `setVelocity(30000, 120)`
- [ ] O5 `createSession(CLAUDE, 10000, 60000, 1797033600, [SVC])`
- [ ] One Claude payment of 10,000 raw via route (a) or (b)
- [ ] *(not part of M1)* O6, O7: Codex renewal

Out of scope until further authorization: Codex payments, the velocity scenario on Aevum, further Owner actions, merges.
