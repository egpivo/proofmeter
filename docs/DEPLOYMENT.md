# Deployment Record: QDay Aevum Testnet

Status: **DEPLOYED** on 2026-11-23. No setup or smoke-test transactions have been sent yet. The vault is unfunded, and `ownerCap` is 0, so it can't pay anything yet.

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
- Next phase, not yet authorized: setup (register service, approve, deposit, caps, velocity, sessions) and the on-chain smoke test.
