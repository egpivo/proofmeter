# Deployment Record: QDay Aevum Testnet

Status: **DEPLOYED** and **smoke-tested** on 2026-11-23. See [On-chain Smoke Test](#on-chain-smoke-test).

Machine-readable copy: [`deployments/aevum-testnet.json`](../deployments/aevum-testnet.json).

## Network

| | |
|---|---|
| Network | QDay Aevum Testnet |
| Chain ID | 44005 |
| RPC | https://rpc-test.qday.info |
| Explorer | https://explorer-test.qday.info/ |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals) |

## Contracts

| Contract | Address | Deploy tx | Gas used |
|---|---|---|---:|
| ServiceRegistry | [`0x30a000e602a501AF028249F928a43C5ecBE04EB7`](https://explorer-test.qday.info/address/0x30a000e602a501AF028249F928a43C5ecBE04EB7) | [`0xd7a93743…c5fa07`](https://explorer-test.qday.info/tx/0xd7a9374335db0e4e1250e12232bcded5642800a70fa59d0cf035b8c7d0c5fa07) | 364,690 |
| PolicyVault | [`0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`](https://explorer-test.qday.info/address/0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0) | [`0x45743957…40ee65`](https://explorer-test.qday.info/tx/0x4574395718070ae55bf4d76bd34fd057d0f7143cbca9956cb6d158f71f40ee65) | 3,019,341 |

- Both transactions are in **block 3,900,780** (indexes 0 and 1).
- They were sent as legacy (type 0) transactions at 1 gwei by Owner/deployer `0x2C58AfB04FD526618F06006C39EE5923b546C716`, nonces 0 and 1.
- Total cost: 3,384,031 gas = **0.003384031 tQDAY**.
- PolicyVault constructor arguments: `(token = tUSD8, registry = ServiceRegistry above)`.
- EIP-712 domain: `ProofMeter PolicyVault` / `1` / 44005 / the vault address.

## Source and build

- Source commit: `a2f6e44897502cd1d6030ac80fac47762f2455e5` (PR #11). Contract sources are unchanged since `65f0b79`.
- Build settings: Foundry 1.5.0-stable, solc 0.8.24, optimizer on with 200 runs, `evm_version = shanghai`, `via_ir = false`, `bytecode_hash = ipfs`.
- Deployed with `script/Deploy.s.sol` using `--account` (an encrypted keystore) and `--legacy`.

## Verification evidence

**Checked independently over RPC** (read-only, after deployment):

| Check | Result |
|---|---|
| Both receipts | `status = 1`, `from` = Owner, `contractAddress` matches, block 3,900,780, type 0, effective gas price 1 gwei |
| Bytecode at addresses | ServiceRegistry 1,440 bytes; PolicyVault 13,585 bytes |
| Runtime bytecode vs. local build at the source commit | ServiceRegistry: byte-identical. PolicyVault: identical apart from its 10 immutable reference slots |
| `owner()` / `token()` / `registry()` | Owner / tUSD8 / ServiceRegistry, all as expected |
| `ownerCap()`, `ownerSpent()`, `attestor()`, `attestorEpoch()` | 0, 0, `0x0`, 0 |
| tUSD8 `balanceOf(vault)` | 0 |
| Owner after deploy | nonce 2; 0.046615969 tQDAY (= 0.05 − 0.003384031, exact); tUSD8 100,000 raw |
| Addresses vs. CREATE prediction (`cast compute-address`, nonces 0 and 1) | match |

**Reported by the owner from the deployment terminal**, and then confirmed by the RPC checks above: the two transaction hashes and the deployment block.

## Source verification

**Not verified.** The Blockscout API returns `is_verified = null` for both addresses. No `forge verify-contract` attempt has been made yet. QDay's starter kit says the explorer verifier isn't working yet. Until it is, the bytecode match above, together with the source commit, is the evidence that the deployed code is the reviewed source.

## Known limitations

- tUSD8 is an upgradeable proxy. The exact-delta transfer checks protect the vault against behaviour changes, but a token upgrade could cause payments to revert.
- `eth_getLogs` is limited to 1,000 blocks per query. Fetch Receipt events in chunks starting at block 3,900,780.
- GitHub Actions CI has not executed (billing), so there is no CI pass to cite.
- No external audit has been done.
- Only tier-0 payments have been exercised on-chain (see the smoke test below).

## On-chain Smoke Test

- **Date:** 2026-11-23, blocks 3,902,754–3,902,937 (08:14:37–08:17:42 UTC).
- **Chain:** 44005.
- **Contracts:** ServiceRegistry `0x30a000e602a501AF028249F928a43C5ecBE04EB7`; PolicyVault `0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`.
- **Plan and full record:** [`SMOKE_TEST_PLAN.md`](SMOKE_TEST_PLAN.md) (§8 has the sender, destination, type, gas and events for each transaction).

**Configuration:**
- Service `keccak256("proofmeter.demo.market-data.v1")` at 10,000 raw.
- Deposit 50,000; `ownerCap` 30,000; velocity 100,000 with a 3,600 s half-life.
- Two sessions (Claude, Codex), each with perTx 10,000, sessionCap 30,000 and expiry 1796026502.

### Broadcast transactions (11, all successful, legacy type 0)

| # | Action | Tx | Block |
|---|---|---|---:|
| T1 | Provider → ServiceRegistry | [`0x9cb1747e3b75c0b9f094a314cab8218d6e2fb044168235fd97877c8b8455da38`](https://explorer-test.qday.info/tx/0x9cb1747e3b75c0b9f094a314cab8218d6e2fb044168235fd97877c8b8455da38) | 3,902,754 |
| T2 | Owner → tUSD8 | [`0x1195384a3352ba8bfff9e6379da754edc3df6c6dd290f9603abf16ab214f9e95`](https://explorer-test.qday.info/tx/0x1195384a3352ba8bfff9e6379da754edc3df6c6dd290f9603abf16ab214f9e95) | 3,902,761 |
| T3 | Owner → PolicyVault | [`0x6fbc4a8be4b00b3935213392a6c9829ef5e697144358e18a5e017695dfa0db1d`](https://explorer-test.qday.info/tx/0x6fbc4a8be4b00b3935213392a6c9829ef5e697144358e18a5e017695dfa0db1d) | 3,902,770 |
| T4 | Owner → PolicyVault | [`0x83dca0aa21f2d9a15464cbe5d46f138a9e4e028d0781e693b1d5879e757e7dae`](https://explorer-test.qday.info/tx/0x83dca0aa21f2d9a15464cbe5d46f138a9e4e028d0781e693b1d5879e757e7dae) | 3,902,774 |
| T5 | Owner → PolicyVault | [`0xa684b039599782c31490a02d2778fa09f679ca69bfa9f89bbc19521ad44e5f77`](https://explorer-test.qday.info/tx/0xa684b039599782c31490a02d2778fa09f679ca69bfa9f89bbc19521ad44e5f77) | 3,902,778 |
| T6 | Owner → PolicyVault | [`0x33a14c8af80a8ba1cac412462253a4550f144c110dbffd8e21eb9f011f54da08`](https://explorer-test.qday.info/tx/0x33a14c8af80a8ba1cac412462253a4550f144c110dbffd8e21eb9f011f54da08) | 3,902,783 |
| T7 | Owner → PolicyVault | [`0x62db0da17c5b0b01808f2717f218e6c50f2b54ee3eee8be102e181649f57c3ff`](https://explorer-test.qday.info/tx/0x62db0da17c5b0b01808f2717f218e6c50f2b54ee3eee8be102e181649f57c3ff) | 3,902,787 |
| T8 | Claude → PolicyVault | [`0x2e1d0f2caf810ce818500347cf18080896384e5382b360e1734f4c952469bf4d`](https://explorer-test.qday.info/tx/0x2e1d0f2caf810ce818500347cf18080896384e5382b360e1734f4c952469bf4d) | 3,902,796 |
| T9 | Codex → PolicyVault | [`0xb6d63ca20e7cd04515487c4e293339ef29e67be025b290f626bf5e9dd0c68dd7`](https://explorer-test.qday.info/tx/0xb6d63ca20e7cd04515487c4e293339ef29e67be025b290f626bf5e9dd0c68dd7) | 3,902,802 |
| T10 | Owner → PolicyVault | [`0x30b9d17c632d0db498b88e17650cd4b8f5394dd03d540c003c5cdc9d6aa4f81b`](https://explorer-test.qday.info/tx/0x30b9d17c632d0db498b88e17650cd4b8f5394dd03d540c003c5cdc9d6aa4f81b) | 3,902,929 |
| T12 | Codex → PolicyVault | [`0xd1d1aacd3eccfbdbed629cef046fb76bf2a531ae639351a33bd8aaed485dde15`](https://explorer-test.qday.info/tx/0xd1d1aacd3eccfbdbed629cef046fb76bf2a531ae639351a33bd8aaed485dde15) | 3,902,937 |

Actions: T1 registerService · T2 approve · T3 deposit · T4 setOwnerCap · T5 setVelocity · T6/T7 createSession · T8/T9/T12 pay · T10 revokeSession.

### Payment and Receipt verification

There are exactly three `Receipt` events from the vault: T8 (Claude, REQ1), T9 (Codex, REQ2) and T12 (Codex, REQ3). Each sits in the same transaction as a tUSD8 `Transfer(Vault → Payee, 10000)`, with matching session, payee and amount. All three have tier 0, watermark `0x0`, service version 1 and session generation 1.

### Read-only revert checks (`eth_call`, never broadcast)

| Check | Method | Caller | requestId | Result |
|---|---|---|---|---|
| T11: Claude after revocation | `eth_call` (not broadcast) | Claude | REQ_REVOKED | reverted `0xec580bc7` = `SessionRevoked()` ✅ |
| T13: Codex 4th payment | `eth_call` (not broadcast) | Codex | REQ4 | reverted `0xe97cfd90` = `OwnerCapExceeded()` ✅ |

Both were checked by the execution script and re-checked independently afterwards.

### Final state

| Item | Expected | Actual (RPC, after T12) | |
|---|---:|---:|---|
| `ownerCap` | 30,000 | 30,000 | ✅ |
| `ownerSpent` | 30,000 | 30,000 | ✅ |
| Claude `getSession` | spent 10,000, revoked | `(10000, 30000, 10000, 1796026502, 1, true)` | ✅ |
| Codex `getSession` | spent 20,000, active | `(10000, 30000, 20000, 1796026502, 1, false)` | ✅ |
| Payee tUSD8 | 30,000 | 30,000 | ✅ |
| Vault tUSD8 | 20,000 | 20,000 | ✅ |
| Owner tUSD8 | 50,000 | 50,000 | ✅ |
| `Receipt` events from the vault | 3 | 3 (T8, T9, T12; found by chunked `eth_getLogs` from block 3,900,780) | ✅ |
| `isRequestIdUsed` REQ1/REQ2/REQ3 | true | true | ✅ |
| `isRequestIdUsed` REQ_REVOKED/REQ4 | false | false | ✅ |
| `currentAccumulator()` | ≤ 30,000e18 | 29,133,325,857,761,862,709,872 (≈ 29,133 raw, decaying) | ✅ |

No discrepancies.

**Scope and qualifications**

- All three payments used **tier 0**: an empty attestation and empty signature, with no attestor configured. The Risk Attestation path (tiers ≥ 1, EIP-712 signatures) was **not** tested on-chain.
- `VelocityCapExceeded` was **not** exercised on-chain. Velocity was configured (100,000 / 3,600 s) and the accumulator updated, but by design it never bound in this test.
- The fourth payment was rejected by **`OwnerCapExceeded`**, checked by `eth_call` only, since the owner cap is checked before velocity.
- Provider API delivery and MCP integration are **not implemented**. Payments here are bare contract calls.
- This is a **functional smoke test, not an external security audit**.
