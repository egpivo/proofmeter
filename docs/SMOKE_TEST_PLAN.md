# On-chain Smoke Test Plan — QDay Aevum Testnet

Status: **PLAN ONLY — NOT EXECUTED.** Every transaction below needs separate, explicit Owner authorization. The Owner runs them from their own terminal using keystores (`--account`). Agents only run the read-only `cast call` / `cast balance` / `eth_call` steps.

Signatures, errors and events below are taken from `contracts/src/interfaces/IPolicyVault.sol`, `IServiceRegistry.sol` and `PolicyVault.sol` at commit `a2f6e44` (contracts unchanged since `65f0b79`). Hashes and selectors were computed with `cast keccak`, `cast sig` and `cast sig-event`.

## 0. Environment

```bash
export R=https://rpc-test.qday.info
export T=0x456569838f1d43009A91ebA4263147Afd7233483     # tUSD8, 6 decimals
export REG=0x30a000e602a501AF028249F928a43C5ecBE04EB7   # ServiceRegistry
export V=0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0     # PolicyVault
export OWNER=0x2C58AfB04FD526618F06006C39EE5923b546C716
export PROVIDER=0x77368178B4247Da9e91f4A536684007fc447266A
export PAYEE=0xf59842502bBcD4a20E28B7Cb907FC5ec78934346
export CLAUDE=0xaFF4162a12273309944E3a9E018b9e3E1c269eCA
export CODEX=0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F

export SVC=0x9bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0
export REQ1=0x3dd67b77d0443f59beeddb81dae5574e40f5467775f9c34a0b12b86ec515d1b5
export REQ2=0xe3fdb2f2b37147644be8b96339c8b71c6a41fcce20a6b1742d463b68bda3336e
export REQ3=0xb89407e69c11525ffc6928fb0d1ae5f38e00ec7f7944cac41da047a3050e0569
export REQ_REVOKED=0xaf3d140c12cbc643f036ecde08ad8756c9f95c436295fd767a2d4bf86302dffa
export REQ4=0x491eae265c7ee29f3d4082cd67ad2219c9bfd86c9284f3a833ff104c5aaec38d

# Tier 0: empty RiskAttestation + empty signature. _resolveTier returns 0 because the attestor is unset.
export NOATT='(0x0000000000000000000000000000000000000000,0,0,0,0x0000000000000000000000000000000000000000000000000000000000000000,0,0)'
export PAY_SIG='pay(bytes32,bytes32,uint256,uint32,(address,uint8,uint48,uint48,bytes32,uint64,uint64),bytes)'
```

Every `cast send` uses `--account <keystore> --rpc-url $R --legacy`. Do **not** use `--private-key`.

## 1. Identifiers (deterministic, unique)

| Name | Preimage (`cast keccak`) | Value |
|---|---|---|
| serviceId | `proofmeter.demo.market-data.v1` | `0x9bba7998f8e48b60d3c06e5558d153d5c87cfcf89cda67746621f45c6762a3c0` |
| requestId 1 (Claude) | `proofmeter.smoke.aevum.req-1` | `0x3dd67b77d0443f59beeddb81dae5574e40f5467775f9c34a0b12b86ec515d1b5` |
| requestId 2 (Codex) | `proofmeter.smoke.aevum.req-2` | `0xe3fdb2f2b37147644be8b96339c8b71c6a41fcce20a6b1742d463b68bda3336e` |
| requestId 3 (Codex) | `proofmeter.smoke.aevum.req-3` | `0xb89407e69c11525ffc6928fb0d1ae5f38e00ec7f7944cac41da047a3050e0569` |
| requestId (Claude after revoke, eth_call only) | `proofmeter.smoke.aevum.req-claude-after-revoke` | `0xaf3d140c12cbc643f036ecde08ad8756c9f95c436295fd767a2d4bf86302dffa` |
| requestId 4 (Codex, eth_call only) | `proofmeter.smoke.aevum.req-4` | `0x491eae265c7ee29f3d4082cd67ad2219c9bfd86c9284f3a833ff104c5aaec38d` |

The revert simulations use their own unused requestIds, so they can't hit `DuplicateRequestId` by accident. Checked read-only on 2026-11-23 (block 3,902,275): `getService(SVC)` returns an empty record, so the service isn't registered yet.

## 2. Parameters and rationale

| Parameter | Value (raw, 6 dp) | Why |
|---|---|---|
| Deposit | 50,000 (0.05) | Covers three payments (30,000) and leaves 20,000 |
| `ownerCap` | 30,000 | Exactly three payments. The 4th fails on check 10 (`OwnerCapExceeded`) |
| `perTxCap` (each session) | 10,000 | Equal to the price. `createSession` requires `perTxCap > 0` and `sessionCap ≥ perTxCap` |
| `sessionCap` (each session) | 30,000 | Above what each session will spend, so the session cap never binds before the owner cap |
| `baseVelocityCap` (tier 0) | 100,000 | See below |
| `halfLife` | 3,600 s | See below. Must be > 0 and ≤ `MAX_HALF_LIFE` (31,536,000) |
| `expiry` | latest block timestamp + 7 days | See below |
| Allowlist | `[SVC]` | Must be non-empty with no zero IDs |

**Velocity.** In `_checkVelocity`, the check is `decayed(acc) + amount ≤ cap`, where the accumulator only shrinks over time. The worst case for three payments is no decay at all, giving an accumulator of 30,000. With `baseVelocityCap = 100,000`, three consecutive 10,000 payments can never trip the velocity limit, whatever the timing.

In `_authorize`, the owner-cap check (step 10) runs **before** velocity (step 11). So the 4th payment fails with `OwnerCapExceeded` and not a velocity error. The owner cap is the limit the test is meant to demonstrate, and velocity stays a configured but non-binding guard.

Setting a cap of exactly 30,000 would add nothing, since the owner cap already blocks the 4th payment first, and it would leave no margin for PRBMath rounding. The 1-hour half-life gives an intuitive decay rate for later tests. It's also the configuration rehearsed on the local Aevum fork in `AEVUM_DEPLOYMENT_PLAN.md`, so the gas figures there apply.

**Expiry.** `createSession` requires `expiry > block.timestamp`, and `pay` requires `block.timestamp < expiry`. Seven days covers the gap between steps that each need Owner approval, without leaving long-lived keys active. Claude is revoked during the test. Codex can be revoked afterwards, or left to expire. Its spending is bounded by the owner cap in any case. Compute the value at execution time:

```bash
export EXPIRY=$(( $(cast block latest -f timestamp --rpc-url $R) + 7*24*3600 ))
```

## 3. Transaction sequence

Gas figures are `gasUsed` measured on the local Aevum fork rehearsal. Actual use can differ slightly because Aevum storage slots start cold or empty. At the observed 1 gwei, 100,000 gas costs 0.0001 tQDAY.

### T1 — Provider registers the Market Data service
- **Sender:** Provider (`pm-provider`) → ServiceRegistry
- **Function:** `registerService(bytes32 serviceId, address payee, uint256 pricePerCall)`
- **Args:** `SVC, PAYEE, 10000`
- **State:** `getService(SVC)` = `(PROVIDER, PAYEE, 10000, 1, true)`
- **Event:** `ServiceRegistered(serviceId indexed, provider indexed, payee, pricePerCall, version)` = `(SVC, PROVIDER, PAYEE, 10000, 1)`, topic0 `0x980a5f21…1cb1`
- **Gas:** about 91,805. **Expect:** success
```bash
cast send $REG "registerService(bytes32,address,uint256)" $SVC $PAYEE 10000 --account pm-provider --rpc-url $R --legacy
```

### T2 — Owner approves the vault
- **Sender:** Owner (`pm-owner`) → tUSD8
- **Function:** `approve(address,uint256)`
- **Args:** `V, 50000`
- **State:** `allowance(OWNER, V)` goes from 0 to 50,000
- **Event:** `Approval(OWNER, V, 50000)`
- **Gas:** about 55,568. **Expect:** success
```bash
cast send $T "approve(address,uint256)" $V 50000 --account pm-owner --rpc-url $R --legacy
```

### T3 — Owner deposits
- **Sender:** Owner → PolicyVault
- **Function:** `deposit(uint256 amount)`
- **Args:** `50000`
- **State:** vault tUSD8 = 50,000; Owner tUSD8 = 50,000; allowance = 0
- **Events:**
  - `Transfer(OWNER, V, 50000)`
  - `Deposited(owner indexed, amount)` = `(OWNER, 50000)`
- **Gas:** about 77,675. **Expect:** success (the exact-delta check passes with today's tUSD8 implementation)
```bash
cast send $V "deposit(uint256)" 50000 --account pm-owner --rpc-url $R --legacy
```

### T4 — Owner sets the owner cap
- **Sender:** Owner → PolicyVault
- **Function:** `setOwnerCap(uint256 cap)`
- **Args:** `30000`
- **State:** `ownerCap()` = 30,000
- **Event:** `OwnerCapSet(30000)`
- **Gas:** about 46,905. **Expect:** success (`cap ≥ ownerSpent = 0`)
```bash
cast send $V "setOwnerCap(uint256)" 30000 --account pm-owner --rpc-url $R --legacy
```

### T5 — Owner configures velocity
- **Sender:** Owner → PolicyVault
- **Function:** `setVelocity(uint256 baseCap, uint256 halfLife)`
- **Args:** `100000, 3600`
- **State:** `baseVelocityCap()` = 100,000; `halfLife()` = 3,600
- **Event:** `VelocitySet(100000, 3600)`
- **Gas:** about 91,870. **Expect:** success
```bash
cast send $V "setVelocity(uint256,uint256)" 100000 3600 --account pm-owner --rpc-url $R --legacy
```

### T6 / T7 — Owner creates the Claude and Codex sessions
- **Sender:** Owner → PolicyVault
- **Function:** `createSession(address key, uint256 perTxCap, uint256 sessionCap, uint48 expiry, bytes32[] allowedServiceIds)`
- **Args:**
  - T6: `CLAUDE, 10000, 30000, EXPIRY, [SVC]`
  - T7: `CODEX, 10000, 30000, EXPIRY, [SVC]`
- **State:**
  - `getSession(key)` = `(10000, 30000, 0, EXPIRY, 1, false)`
  - `isServiceAllowed(key, SVC)` = true
- **Event:** `SessionCreated(key indexed, generation indexed, perTxCap, sessionCap, expiry, allowedServiceIds)` with generation 1
- **Gas:** about 118,789 each. **Expect:** success
```bash
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CLAUDE 10000 30000 $EXPIRY "[$SVC]" --account pm-owner --rpc-url $R --legacy
cast send $V "createSession(address,uint256,uint256,uint48,bytes32[])" $CODEX  10000 30000 $EXPIRY "[$SVC]" --account pm-owner --rpc-url $R --legacy
```

### T8 — Claude pays (payment 1)
- **Sender:** Claude (`pm-claude`) → PolicyVault
- **Function:** `pay(bytes32 serviceId, bytes32 requestId, uint256 expectedPrice, uint32 expectedServiceVersion, RiskAttestation attestation, bytes signature)`
- **Args:** `SVC, REQ1, 10000, 1, NOATT, 0x`
- **State:**
  - `ownerSpent` = 10,000
  - Claude `spent` = 10,000
  - `isRequestIdUsed(REQ1)` = true
  - vault 40,000; payee 10,000
  - `currentAccumulator() > 0`
- **Events:**
  - tUSD8 `Transfer(V, PAYEE, 10000)`
  - `Receipt(owner, session indexed, serviceId indexed, requestId indexed, payee, amount, serviceVersion, appliedTier, dataWatermark, sessionGeneration, timestamp)` = `(OWNER, CLAUDE, SVC, REQ1, PAYEE, 10000, 1, 0, 0x0, 1, block.timestamp)`, topic0 `0x0932826b…61ee`
- **Gas:** about 185,245 (first payment writes several fresh slots). **Expect:** success

Pre-flight with `cast call` (same arguments, `--from $CLAUDE`) before sending.
```bash
cast send $V "$PAY_SIG" $SVC $REQ1 10000 1 "$NOATT" 0x --account pm-claude --rpc-url $R --legacy
```

### T9 — Codex pays (payment 2)
- **Sender:** Codex (`pm-codex`)
- **Function:** `pay`, same signature
- **Args:** `SVC, REQ2, 10000, 1, NOATT, 0x`
- **State:** `ownerSpent` = 20,000; Codex `spent` = 10,000; vault 30,000; payee 20,000
- **Events:** `Transfer(V, PAYEE, 10000)` and `Receipt(…, session = CODEX, requestId = REQ2, …, sessionGeneration = 1, …)`
- **Gas:** about 151,253. **Expect:** success
```bash
cast send $V "$PAY_SIG" $SVC $REQ2 10000 1 "$NOATT" 0x --account pm-codex --rpc-url $R --legacy
```

### T10 — Owner revokes Claude
- **Sender:** Owner → PolicyVault
- **Function:** `revokeSession(address key)`
- **Args:** `CLAUDE`
- **State:** `getSession(CLAUDE).revoked` = true; `spent` stays 10,000
- **Event:** `SessionKeyRevoked(CLAUDE, 1)`
- **Gas:** about 28,932. **Expect:** success
```bash
cast send $V "revokeSession(address)" $CLAUDE --account pm-owner --rpc-url $R --legacy
```

### T11 — Claude after revocation: `eth_call` only, never broadcast
- **Args:** `SVC, REQ_REVOKED, 10000, 1, NOATT, 0x`, from CLAUDE
- **Expect:** revert `SessionRevoked()`, selector `0xec580bc7` (check 2, before any service or cap check)
```bash
cast call $V "$PAY_SIG" $SVC $REQ_REVOKED 10000 1 "$NOATT" 0x --from $CLAUDE --rpc-url $R
```

### T12 — Codex pays (payment 3)
- **Args:** `SVC, REQ3, 10000, 1, NOATT, 0x`
- **State:**
  - `ownerSpent` = 30,000 (= `ownerCap`)
  - Codex `spent` = 20,000
  - vault 20,000; payee 30,000
- **Events:** `Transfer(V, PAYEE, 10000)` and `Receipt(…, CODEX, SVC, REQ3, …)`
- **Gas:** about 134,165. **Expect:** success
```bash
cast send $V "$PAY_SIG" $SVC $REQ3 10000 1 "$NOATT" 0x --account pm-codex --rpc-url $R --legacy
```

### T13 — Codex's 4th payment: `eth_call` only, never broadcast
- **Args:** `SVC, REQ4, 10000, 1, NOATT, 0x`, from CODEX
- **Expect:** revert `OwnerCapExceeded()`, selector `0xe97cfd90`.

The checks that run before it all pass:
- the session is valid, active and unexpired;
- the service is allowed, and the price and version match;
- `perTx` 10,000 ≤ 10,000;
- the session total 30,000 ≤ 30,000.

The owner total would be 40,000, which is over 30,000, so the payment stops there. It never reaches the velocity check.
```bash
cast call $V "$PAY_SIG" $SVC $REQ4 10000 1 "$NOATT" 0x --from $CODEX --rpc-url $R
```

Failing transactions are **not** broadcast. A revert emits no events, and `eth_call` against the latest block is sufficient evidence. Use `cast decode-error <data> --sig "OwnerCapExceeded()"` (or compare the selector) if cast prints raw revert data.

## 4. Read-only verification after each step

```bash
cast call $REG "getService(bytes32)(address,address,uint256,uint32,bool)" $SVC --rpc-url $R          # after T1
cast call $T "allowance(address,address)(uint256)" $OWNER $V --rpc-url $R                           # after T2/T3
cast call $T "balanceOf(address)(uint256)" $V --rpc-url $R                                          # after T3, T8, T9, T12
cast call $T "balanceOf(address)(uint256)" $PAYEE --rpc-url $R                                      # after each pay
cast call $V "ownerCap()(uint256)" --rpc-url $R                                                     # after T4
cast call $V "baseVelocityCap()(uint256)" --rpc-url $R; cast call $V "halfLife()(uint256)" --rpc-url $R   # after T5
cast call $V "getSession(address)((uint256,uint256,uint256,uint48,uint64,bool))" $CLAUDE --rpc-url $R      # after T6, T8, T10
cast call $V "getSession(address)((uint256,uint256,uint256,uint48,uint64,bool))" $CODEX --rpc-url $R       # after T7, T9, T12
cast call $V "isServiceAllowed(address,bytes32)(bool)" $CLAUDE $SVC --rpc-url $R                    # after T6/T7 (also CODEX)
cast call $V "ownerSpent()(uint256)" --rpc-url $R                                                   # after each pay
cast call $V "isRequestIdUsed(bytes32)(bool)" $REQ1 --rpc-url $R                                    # after each pay (REQ2, REQ3)
cast call $V "currentAccumulator()(uint256)" --rpc-url $R                                           # UD60x18; ≤ 30000e18
cast receipt <txhash> --rpc-url $R                                                                  # status 1, logs
```

Receipt evidence: fetch the logs in chunks of at most 1,000 blocks (an Aevum limit), starting at the first payment block:

```bash
cast logs --from-block <B> --to-block <B+999> --address $V 0x0932826bf861c2b83460864e89efc429ff4773a6e6c0c73b2a6e73a1cf6461ee --rpc-url $R
```

`session`, `serviceId` and `requestId` are indexed (topics 1–3). The rest is ABI-encoded in `data`, in this order: `owner, payee, amount, serviceVersion, appliedTier, dataWatermark, sessionGeneration, timestamp`.

## 5. Expected final state

| Item | Expected |
|---|---|
| Vault deposits | 50,000 total (one `Deposited` event) |
| `ownerCap` / `ownerSpent` | 30,000 / 30,000 |
| Claude `getSession` | spent 10,000, generation 1, **revoked = true** |
| Codex `getSession` | spent 20,000, generation 1, revoked = false |
| Payee tUSD8 | 30,000 |
| Vault tUSD8 | 20,000 |
| Owner tUSD8 | 50,000 |
| `Receipt` events | exactly 3: REQ1 (Claude), REQ2 (Codex), REQ3 (Codex); all tier 0, watermark 0x0, version 1, generation 1 |
| `isRequestIdUsed` | REQ1–3 true; REQ_REVOKED and REQ4 false |
| T11 `eth_call` | `SessionRevoked()` `0xec580bc7` |
| T13 `eth_call` | `OwnerCapExceeded()` `0xe97cfd90` |

## 6. Gas and wallet budget (balances read on 2026-11-23, block 3,902,275)

| Wallet | tQDAY now | tUSD8 now | Nonce | Planned txs | Gas (approx.) | Cost at 1 gwei | Headroom |
|---|---:|---:|---:|---|---:|---:|---|
| Owner | 0.046615969 | 100,000 | 2 | T2–T7, T10 | ≈ 538,500 | ≈ 0.00054 | ~86× |
| Provider | 0.01 | 0 | 0 | T1 | ≈ 91,800 | ≈ 0.00009 | ~100× |
| Claude | 0.01 | 0 | 0 | T8 | ≈ 185,200 | ≈ 0.00019 | ~50× |
| Codex | 0.01 | 0 | 0 | T9, T12 | ≈ 285,400 | ≈ 0.00029 | ~35× |
| Payee | 0 | 0 | 0 | none (receives only) | 0 | 0 | n/a |

No wallet is short of gas. Even if `cast send` estimates came in 2× above the fork measurements, every wallet would still have more than 15× headroom. The `eth_call` simulations cost nothing.

Re-read every balance and nonce right before execution. Current vault state is `halfLife = 0`, `baseVelocityCap = 0`, `ownerCap = 0` and allowance 0, which is consistent with nothing having been configured.

## 7. Acceptance checklist

- [ ] T1: `getService(SVC)` = `(PROVIDER, PAYEE, 10000, 1, true)`; `ServiceRegistered` emitted
- [ ] T2–T3: Owner→vault `Transfer` of 50,000; `Deposited(OWNER, 50000)`; vault balance 50,000; allowance back to 0
- [ ] T4: `ownerCap()` = 30,000
- [ ] T5: `baseVelocityCap()` = 100,000, `halfLife()` = 3,600
- [ ] T6–T7: both sessions are generation 1, perTx 10,000, sessionCap 30,000, unrevoked, with `SVC` allowed
- [ ] T8, T9, T12 succeed; three `Receipt` events with REQ1/REQ2/REQ3
- [ ] Each `Receipt` (session, payee, amount) matches the `Transfer(V → PAYEE, 10000)` in the same transaction
- [ ] T10: `SessionKeyRevoked(CLAUDE, 1)`; Claude `revoked = true`
- [ ] T11 `eth_call` reverts `SessionRevoked()` (`0xec580bc7`)
- [ ] Codex keeps working after Claude is revoked (T12 succeeds)
- [ ] T13 `eth_call` reverts `OwnerCapExceeded()` (`0xe97cfd90`)
- [ ] Final balances: payee 30,000, vault 20,000, Owner 50,000; `ownerSpent` 30,000; Claude 10,000; Codex 20,000
- [ ] Transaction hashes and blocks are recorded in `docs/DEPLOYMENT.md` / a smoke-test record (separate approval for the commit)
