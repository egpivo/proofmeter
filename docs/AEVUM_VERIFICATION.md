# Aevum Verification

All checks run on **2026-11-22** against `https://rpc-test.qday.info` (Foundry `cast` 1.5.0) unless noted. No transactions were sent; nothing had been deployed at that time. These are historical pre-deployment checks. For current deployment status (deployed 2026-11-23, chain 44005) see [DEPLOYMENT.md](DEPLOYMENT.md) and [`deployments/aevum-testnet.json`](../deployments/aevum-testnet.json).

| Item | Status | Evidence | Consequence |
|---|---|---|---|
| Chain ID & RPC | **VERIFIED** | `cast chain-id --rpc-url $R` → `44005`; `cast block-number` → `3840809`; latest block gasLimit 30,000,000, baseFee 7 wei | Deploy preflight hard-codes `block.chainid == 44005` |
| tUSD8 contract & decimals | **VERIFIED** | `0x456569838f1d43009A91ebA4263147Afd7233483`: `decimals()`→`6`, `symbol()`/`name()`→`"tUSD8"`, `totalSupply()`→`3227400000000` | All amounts are raw 6-decimal units |
| tUSD8 is upgradeable | **VERIFIED** (new finding) | Runtime bytecode exposes `upgradeTo`/`upgradeToAndCall`/`implementation()`/`admin()`/`changeAdmin`; impl at legacy ZeppelinOS slot `0x7050c9e0…f8c3` = `0xD6bE708F41b07b2F4A7B48889b8e16626e317597`; explorer `/api/v2/smart-contracts/<token>` reports `proxy_type: eip1967` with same impl; source **not verified** on explorer | Token behavior can change under us. PolicyVault enforces exact debit/credit deltas and reverts `TokenTransferMismatch` on deviation |
| EVM fork level | **VERIFIED** | `cast call --create 0x5f5ff3` (PUSH0) → success; `…5d…` (TSTORE) → `invalid opcode: TSTORE`; `…5e…` (MCOPY) → `invalid opcode: MCOPY` | `evm_version = "shanghai"`; must not use `ReentrancyGuardTransient` or any Cancun opcode |
| Contracts execute on Aevum EVM | **VERIFIED (simulation)** | `cast call --create <creation bytecode>` for ServiceRegistry and PolicyVault (args: tUSD8, dummy registry) both return runtime code | Bytecode is compatible; real deployment done later on 2026-11-23 (see DEPLOYMENT.md) |
| ERC-4337 EntryPoint v0.7 | **INCONCLUSIVE** | `cast code 0x0000000071727De22E5E9d8BAf0edAc6f37da032` → 16 KB of code. Bytecode not compared against canonical; v0.6 (`0x5FF137D4…2789`) and v0.8 (`0x4337084D…f108`) have no code | Not a dependency; EOA session keys are used |
| ERC-4337 bundler / paymaster | **UNVERIFIED — conflicting official statements** (2026-11-23) | qday.io: "Native x402 and AA smart wallet support are live on Aevum Testnet" and "stablecoin paymaster [is] live", but "Docs, contract addresses and endpoints … will be published in the QDay docs" (none published). `qday-io/aevum-starter-kit` FAQ: "there's no officially supported bundler or paymaster" for the challenge. No bundler URL or paymaster address found | Not a dependency (EOA session keys). Optional future integration only after QDay publishes addresses |
| Official x402 facilitator | **ANNOUNCED, NOT PUBLISHED** (2026-11-23) | qday.io: "Agent payments with x402 are live on Aevum Testnet"; endpoints/addresses "will be published in the QDay docs". No facilitator URL found in official sources. Starter kit: settlement must happen on Aevum (x402 on Base does not count) | Provider API keeps the x402-style fallback flow (frozen decision) until an official endpoint is published |
| ERC-8004 registry | **NOT FOUND** (2026-11-23) | Not mentioned on qday.io or in the official starter kit README; no address invented | Not used; optional future integration |
| Explorer source verification | **NOT WORKING (per official kit)** | Explorer is Blockscout (`/api/v2/config/backend-version` → `v6.9.2-beta`); Etherscan-style `api?module=contract&action=getsourcecode` responds | Verification config API lists `standard-input`, solc `v0.8.24+commit.e11b9ed9`, EVM `shanghai`; but the official starter kit (2026-11-16) says "the explorer's verifier isn't working yet". Try once after deployment; fall back to addresses + source-commit link |
| Faucet limits | **PARTIALLY CONFIRMED** (2026-11-23) | Official starter kit: Discord faucet `/faucet <address>` gives **1 tQDAY + 5 tUSD8, once per Discord account and once per address**, no mainnet balance needed. Web faucet `https://faucet.qday.info/en`: rules are rendered client-side and could not be read ("check the page for its rules"). Owner-observed web faucet grant: 5 tQDAY + 1 tUSD8 to a mainnet-linked address | Smoke test sized to 0.05 tUSD8 deposit. A dedicated wallet needs funding by transfer (`WALLET_SETUP.md`) or the Discord faucet |
| CREATE2 deployer `0x4e59…956C` | VERIFIED present | `cast code` non-empty | Optional deterministic deployment |
| Transaction type | **OFFICIAL GUIDANCE** | Starter kit: scripts, relayer and QDay's faucet send legacy (type 0) transactions | Use `--legacy` for broadcasts |
| `eth_getLogs` range | **OFFICIAL GUIDANCE** | Starter kit: queries over more than 1,000 blocks fail | Evidence tooling must chunk from the deploy block |
| tUSD8 extras | **OFFICIAL (starter kit)** | "USDC-style (EIP-2612 `permit`, EIP-3009 signed transfers), EIP-712 domain `name: "tUSD8"`, `version: "2"`" | Not used by PolicyVault; noted for future gasless flows |

Source notes: "official" = qday.io or the `qday-io` GitHub org (`qday-io/aevum-starter-kit`, README updated 2026-11-16). Other participants' repositories found by search are **not** treated as sources.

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
