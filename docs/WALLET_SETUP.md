# Wallet Setup Runbook — QDay Aevum Testnet

**The owner performs every step here.** No agent creates wallets, holds keys or moves funds.

> **Never** paste a private key, seed phrase or keystore password into an AI agent, a chat, an issue, a PR, a commit, a shell history line, `.env` or any file inside this repository. Agents may only ever see **public addresses**.

Network: QDay Aevum Testnet, RPC `https://rpc-test.qday.info`, chain ID `44005`, native token tQDAY, explorer `https://explorer-test.qday.info/`. tUSD8: `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals). All wallets below are **testnet-only** and must never hold mainnet assets.

## 1. Roles

| Role | Keystore name | Responsibility | Signs | Funding target |
|---|---|---|---|---|
| Owner / deployer | `pm-owner` | Deploys ServiceRegistry and PolicyVault (becomes the immutable vault `owner`), approves and deposits tUSD8, sets caps and velocity, creates and revokes sessions | deploy, approve, deposit, policy, sessions | **0.05 tQDAY + 0.10 tUSD8** |
| Provider | `pm-provider` | Registers the demo service in ServiceRegistry | `registerService` | **0.01 tQDAY** |
| Payee | `pm-payee` | Receives service payments | nothing | **0** |
| Claude session | `pm-claude` | Pays from the vault as the Claude runtime | `pay` | **0.01 tQDAY** |
| Codex session | `pm-codex` | Pays from the vault as the Codex runtime | `pay` | **0.01 tQDAY** |

Provider and Payee **may share one address** if you prefer (register the service with `payee = provider`). The vault rejects only `payee == vault`. Keep the Owner separate from both session keys and from the payee, so the demo shows independent roles.

The faucet-funded address `0x3dCe28873Fe151475D01522BA242C0859800d8aE` is mainnet-linked. Use it only as a **funding source** from MetaMask (§4). Never export its key, and never use it as Owner or any other role.

## 2. Create keystores (outside the repository)

`cast wallet new` writes an encrypted JSON keystore and prompts for a password (hidden). **Always pass a directory.** Without one, cast prints the raw private key to the terminal.

```bash
mkdir -p ~/.foundry/keystores            # Foundry's default; outside the repo
for r in pm-owner pm-provider pm-payee pm-claude pm-codex; do
  cast wallet new ~/.foundry/keystores "$r"    # prompts for a password; prints the address only
done
cast wallet list                          # lists names only
```

Use a different strong password per keystore, kept in a password manager. Do not use `--unsafe-password` or `CAST_PASSWORD`; both expose the password via shell history or the environment.

Check that nothing landed in the repo:

```bash
git -C /path/to/proofmeter status --short   # must not show any keystore / *.json key file
```

## 3. Retrieve public addresses

```bash
for r in pm-owner pm-provider pm-payee pm-claude pm-codex; do
  printf '%-12s ' "$r"; cast wallet address --account "$r"   # prompts for that keystore's password
done
```

Only these public addresses go to agents, issues or `deployments/aevum-testnet.json`.

## 4. Fund from MetaMask (testnet)

1. MetaMask → *Add network manually*: name `QDay Aevum Testnet`, RPC `https://rpc-test.qday.info`, chain ID `44005`, symbol `tQDAY`, explorer `https://explorer-test.qday.info/`.
2. Import token: address `0x456569838f1d43009A91ebA4263147Afd7233483`, symbol `tUSD8`, decimals `6`.
3. From the faucet-funded account, send:
   - **0.05 tQDAY** → `pm-owner`
   - **0.10 tUSD8** → `pm-owner` (MetaMask shows human units; 0.10 = 100,000 raw)
   - **0.01 tQDAY** each → `pm-provider`, `pm-claude`, `pm-codex`
   - nothing → `pm-payee`
4. Check each address on the explorer before continuing.

Privacy note: these transfers publicly link the new testnet addresses to the faucet address. If that matters, fund `pm-owner` first and send the smaller amounts from `pm-owner`.

## 5. Verify balances (read-only)

```bash
export AEVUM_RPC_URL=https://rpc-test.qday.info
T=0x456569838f1d43009A91ebA4263147Afd7233483
for r in pm-owner pm-provider pm-payee pm-claude pm-codex; do
  A=$(cast wallet address --account "$r")
  echo "$r $A tQDAY=$(cast balance "$A" --ether --rpc-url $AEVUM_RPC_URL) tUSD8_raw=$(cast balance "$A" --erc20 $T --rpc-url $AEVUM_RPC_URL)"
done
```

Expected: owner ≥ 0.05 tQDAY and tUSD8_raw ≥ 100000; provider/claude/codex ≥ 0.01 tQDAY; payee 0. To avoid password prompts here, you can paste the five **public** addresses instead of calling `cast wallet address`.

## 6. Signing with `--account` (after owner approval only)

```bash
cd contracts
forge script script/Deploy.s.sol --rpc-url aevum \
  --account pm-owner --sender <pm-owner address> --broadcast
cast send <vault> "deposit(uint256)" 50000 --account pm-owner --rpc-url $AEVUM_RPC_URL
```

- Foundry decrypts the keystore in-process after a hidden password prompt. The key never appears in arguments, env vars or files.
- **Do not** use `--private-key`, `PRIVATE_KEY=` in `.env`, or `--unsafe-password`. Leave `OWNER_PRIVATE_KEY` in `.env.example` empty and unused.
- Run signing commands in your own terminal. Agents are limited to read-only commands (`cast call`, `cast balance`, simulation without `--broadcast`).
- Clear shell history of anything sensitive (`history -d <n>`), and never share terminal transcripts that contain prompts' surrounding output.

## 7. Prohibitions (summary)

- No private keys, seed phrases or keystore passwords given to agents, chats, issues, PRs or commits.
- No keystore files inside the repository (`.gitignore` is not a safety net).
- No mainnet assets in these wallets; no reuse of these keys on any other network.
- The production attestor key (a later milestone) is a sixth, separate key. It never signs on forks or test environments (see `EIP712_OWNER_REVIEW.md`).
