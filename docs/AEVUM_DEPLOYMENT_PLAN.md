# Aevum Testnet Deployment Plan (Phase 1.3)

Status: **PREPARED — NOT BROADCAST.** Requires (a) owner sign-off of `EIP712_OWNER_REVIEW.md`, (b) a dedicated Aevum-only deployer wallet, funded as below, and (c) explicit owner approval to broadcast.

Target: QDay Aevum Testnet only. RPC `https://rpc-test.qday.info`, chain ID 44005, tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals). All amounts below are raw 6-decimal units unless stated otherwise.

## 1. Evidence gathered without broadcasting (2026-11-23)

| Check | Result |
|---|---|
| Live RPC | chainId 44005; block 3,884,600; gas price 1 gwei (`eth_gasPrice`), baseFee 7 wei, block gas limit 30M |
| tUSD8 | 1,496 bytes of code; `decimals()` = 6; `symbol()` = `tUSD8`; upgradeable proxy, impl `0xD6bE…7597` (unchanged since 2026-11-22) |
| `forge script script/Deploy.s.sol --rpc-url aevum --sender <addr>` (no `--broadcast`) | Preflight passed; both constructors succeeded; `owner == sender`; token/registry references correct |
| Full smoke rehearsal on a **local** anvil fork of Aevum (real tUSD8 proxy state, chain 44005, nothing sent to Aevum) | All 10 scenario steps behaved as expected (table §4) |

## 2. Gas (measured on the local fork, `gasUsed`)

| Step | Sender | gasUsed |
|---|---|---:|
| Deploy ServiceRegistry | deployer | 364,690 |
| Deploy PolicyVault | deployer | 3,019,353 |
| `registerService` | provider | 91,805 |
| tUSD8 `approve(vault, 50000)` | deployer | 55,568 |
| `deposit(50000)` | deployer | 77,675 |
| `setOwnerCap(30000)` | deployer | 46,905 |
| `setVelocity(100000, 3600)` | deployer | 91,870 |
| `createSession` ×2 | deployer | 118,789 each |
| Claude `pay` (first payment) | claude | 185,245 |
| Codex `pay` (first for codex) | codex | 151,253 |
| `revokeSession(claude)` | deployer | 28,932 |
| Codex `pay` (subsequent) | codex | 134,165 |
| **Total** | | **≈ 4.49M gas** |

At 1 gwei that is ≈ 0.0045 tQDAY in total. `forge script`'s own estimate (with buffer) was 4,399,255 gas for the two deployments.

## 3. Wallets and funding (owner action; nothing is created or transferred by the agent)

The faucet address `0x3dCe…d8aE` is mainnet-linked and **must not** be used. Its address appeared only as a simulation `--sender`; no key was used.

| Role | Requirement | Recommended funding |
|---|---|---|
| Deployer / Owner (dedicated, Aevum-only) | deploys both contracts, owns the vault, deposits | **0.05 tQDAY** (≈ 10× the ~0.0045 needed) and **0.10 tUSD8** (100,000 raw; 50,000 is the minimum for the deposit) |
| Provider (testnet-only) | `registerService` | 0.01 tQDAY |
| Payee (testnet-only) | receives payments; sends nothing | 0 |
| Claude session key (testnet-only) | 1–2 `pay` | 0.01 tQDAY |
| Codex session key (testnet-only) | 3 `pay` | 0.01 tQDAY |

Keys: create them with `cast wallet new` / `cast wallet import --interactive` into a keystore **outside the repo**. Use `--account <name>` (keystore) when broadcasting; never put a raw `--private-key` on the command line or in `.env`. The agent must never see key material.

Predicted addresses: CREATE addresses depend on the deployer address and nonce. For a fresh deployer, `ServiceRegistry = CREATE(deployer, 0)` and `PolicyVault = CREATE(deployer, 1)`. Compute them with `cast compute-address <deployer> --nonce 0|1` once the deployer is known.

## 4. Smoke-test sequence (rehearsed on a local fork; to be executed only after approval)

Config: service `keccak256("proofmeter.demo.api.v1")` = `0x8ba31aee…7f3`, price 10,000. Deposit 50,000, ownerCap 30,000, perTx 10,000, each sessionCap 30,000, tier-0 velocity 100,000, half-life 3,600 s, expiry now + 24 h, allowlist = demo service only, tier 0 (no attestation).

| # | Action | Fork result |
|---|---|---|
| S1 | Claude `pay(svc, keccak("smoke-1"), 10000, 1, emptyAtt, 0x)` | success; logs: tUSD8 Transfer (vault → payee, 10,000) + Receipt (session = claude, requestId = keccak("smoke-1"), amount 10,000, version 1, tier 0, gen 1) |
| S3 | Codex reads `ownerSpent` | 10,000 |
| S4 | Codex pays | success; `ownerSpent` = 20,000 |
| S6 | Owner `revokeSession(claude)` | success |
| S7 | Claude pays (**eth_call only**) | reverts `0xec580bc7` = `SessionRevoked()` |
| S8 | Codex pays | success; `ownerSpent` = 30,000 |
| S10 | Codex pays (**eth_call only**) | reverts `0xe97cfd90` = `OwnerCapExceeded()` |
| End | | payee +30,000; vault holds 20,000; claude spent 10,000 (revoked); codex spent 20,000 |

S7 and S10 are checked with `eth_call`, so no reverting transaction needs to be broadcast. If the owner wants on-chain failed transactions as evidence, that needs separate approval; failed transactions emit no events anyway.

## 5. Broadcast commands (for the owner to run after approval)

```bash
cd contracts
export AEVUM_RPC_URL=https://rpc-test.qday.info
forge script script/Deploy.s.sol --rpc-url aevum --account <deployer-keystore> --sender <deployer> --broadcast --legacy
```

Then run the setup and smoke calls from §4 with `cast send --account <name> --legacy`. QDay's official starter kit and faucet send legacy (type 0) transactions (`qday-io/aevum-starter-kit` README, "Legacy transactions"); use `--legacy` to match. Wallet creation and signing are covered in `WALLET_SETUP.md`.

## 6. Source verification (Blockscout v6.9.2-beta)

The explorer API advertises `standard-input` verification, `v0.8.24+commit.e11b9ed9` and EVM `shanghai`. **However, QDay's official starter kit says "the explorer's verifier isn't working yet, so `forge verify-contract` will fail for now"**, and recommends publishing contract addresses plus a link to the exact source commit instead. Plan: try the commands below once; if they fail, record the failure and publish addresses + commit link in `deployments/aevum-testnet.json` and the README. Verification is not a blocker for deployment. Settings: solc 0.8.24, optimizer on, 200 runs, `evm_version = shanghai`, `via_ir = false`, `bytecode_hash = ipfs`.

```bash
forge verify-contract <REGISTRY> src/ServiceRegistry.sol:ServiceRegistry \
  --chain-id 44005 --verifier blockscout --verifier-url https://explorer-test.qday.info/api/
forge verify-contract <VAULT> src/PolicyVault.sol:PolicyVault \
  --chain-id 44005 --verifier blockscout --verifier-url https://explorer-test.qday.info/api/ \
  --constructor-args $(cast abi-encode "constructor(address,address)" 0x456569838f1d43009A91ebA4263147Afd7233483 <REGISTRY>)
```

Success is claimed only when the explorer shows verified source.

## 7. Risks

- tUSD8 is upgradeable; the rehearsal confirmed exact-delta transfers with today's implementation only.
- Gas price can change; the reserve covers about 10×.
- The rehearsal used anvil's local accounts as provider, payee and session keys; real addresses change only the addresses, not the gas profile.
- GitHub Actions has still not executed (billing).
- `eth_getLogs` is limited to 1,000 blocks per query on Aevum (starter kit). Record the deploy block so Receipt evidence can be fetched in chunks.
- The production attestor key must never sign on a fork: same chain ID + same vault address are indistinguishable to EIP-712 (see `EIP712_OWNER_REVIEW.md`).
