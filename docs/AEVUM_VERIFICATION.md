# Aevum Verification

All checks run on **2026-11-22** against `https://rpc-test.qday.info` (Foundry `cast` 1.5.0) unless noted. No transactions were sent; nothing has been deployed.

| Item | Status | Evidence | Consequence |
|---|---|---|---|
| Chain ID & RPC | **VERIFIED** | `cast chain-id --rpc-url $R` → `44005`; `cast block-number` → `3840809`; latest block gasLimit 30,000,000, baseFee 7 wei | Deploy preflight hard-codes `block.chainid == 44005` |
| tUSD8 contract & decimals | **VERIFIED** | `0x456569838f1d43009A91ebA4263147Afd7233483`: `decimals()`→`6`, `symbol()`/`name()`→`"tUSD8"`, `totalSupply()`→`3227400000000` | All amounts are raw 6-decimal units |
| tUSD8 is upgradeable | **VERIFIED** (new finding) | Runtime bytecode exposes `upgradeTo`/`upgradeToAndCall`/`implementation()`/`admin()`/`changeAdmin`; impl at legacy ZeppelinOS slot `0x7050c9e0…f8c3` = `0xD6bE708F41b07b2F4A7B48889b8e16626e317597`; explorer `/api/v2/smart-contracts/<token>` reports `proxy_type: eip1967` with same impl; source **not verified** on explorer | Token behavior can change under us. PolicyVault enforces exact debit/credit deltas and reverts `TokenTransferMismatch` on deviation |
| EVM fork level | **VERIFIED** | `cast call --create 0x5f5ff3` (PUSH0) → success; `…5d…` (TSTORE) → `invalid opcode: TSTORE`; `…5e…` (MCOPY) → `invalid opcode: MCOPY` | `evm_version = "shanghai"`; must not use `ReentrancyGuardTransient` or any Cancun opcode |
| Contracts execute on Aevum EVM | **VERIFIED (simulation)** | `cast call --create <creation bytecode>` for ServiceRegistry and PolicyVault (args: tUSD8, dummy registry) both return runtime code | Bytecode is compatible; real deployment still TODO |
| ERC-4337 EntryPoint v0.7 | **INCONCLUSIVE** | `cast code 0x0000000071727De22E5E9d8BAf0edAc6f37da032` → 16 KB of code. Bytecode not compared against canonical; v0.6 (`0x5FF137D4…2789`) and v0.8 (`0x4337084D…f108`) have no code | Not a dependency; EOA session keys are used |
| ERC-4337 bundler | **TODO(verify)** | No official bundler endpoint found | Not a dependency |
| Official x402 facilitator | **NOT FOUND** | Web search (2026-11-22) returned no Aevum/QDay facilitator | Provider API uses the x402-style fallback flow (frozen decision) |
| ERC-8004 registry | **NOT FOUND / TODO(verify)** | No Aevum deployment address found; no address invented | Not used in Phase 1 |
| Explorer source verification | **INCONCLUSIVE** | Explorer is Blockscout (`/api/v2/config/backend-version` → `v6.9.2-beta`); Etherscan-style `api?module=contract&action=getsourcecode` responds | Expect `forge verify-contract --verifier blockscout --verifier-url https://explorer-test.qday.info/api/`; confirm on first deployment |
| Faucet limits | **TODO(verify)** | No official faucet URL/limits found | Budget tests must assume scarce testnet tUSD8 |
| CREATE2 deployer `0x4e59…956C` | VERIFIED present | `cast code` non-empty | Optional deterministic deployment |

## Deployment preflight (Phase 1.1, re-checked 2026-11-23)

`contracts/script/DeployPreflight.sol` enforces the fixed competition requirements before `Deploy.s.sol` broadcasts anything. These values are **compile-time constants**: no environment variable can override them (`EXPECTED_CHAIN_ID` and `TUSD8_ADDRESS` were removed; `test_EnvCannotOverrideChainOrToken` proves that setting them has no effect).

| Check | Constant / rule | Error |
|---|---|---|
| Chain ID | exactly `44005` | `WrongChainId(actual)` |
| Token address | exactly `0x456569838f1d43009A91ebA4263147Afd7233483` | (not configurable) |
| Token bytecode | `TUSD8.code.length > 0` | `TokenHasNoCode` |
| Token decimals | `decimals() == 6` (call must succeed) | `WrongTokenDecimals(actual)` / `TokenDecimalsUnreadable` |
| Existing registry | if `REGISTRY_ADDRESS` set, it must have bytecode | `RegistryHasNoCode(addr)` |

Unit tests: `contracts/test/DeployPreflight.t.sol` (10 tests, uses `vm.chainId` / `vm.etch`).

Live preflight evidence (simulation only, **no `--broadcast`, no transaction signed or sent**):

| Command (from `contracts/`, `AEVUM_RPC_URL=$R`) | Result |
|---|---|
| `forge script script/Deploy.s.sol --rpc-url aevum` | `Script ran successfully` … `SIMULATION COMPLETE` (preflight passed against the live token) |
| `REGISTRY_ADDRESS=0x…dEaD forge script script/Deploy.s.sol --rpc-url aevum` | `script failed: RegistryHasNoCode(0x…dEaD)` |
| `forge script script/Deploy.s.sol` (local chain 31337) | `WrongChainId(31337)` |

`R=https://rpc-test.qday.info`. Commands are reproducible; see `README.md` for the full list.
