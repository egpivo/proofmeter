# mcp-server

An MCP server (stdio) that gives one AI runtime (Claude **or** Codex) ProofMeter payment tools. Run one process per runtime, each with its own session signer. Both draw on the same Owner budget on-chain.

## Tools
| Tool | Returns |
|---|---|
| `list_services` | Active registry services (from chunked `ServiceRegistered` logs plus current `getService`): price, version, payee |
| `get_budget` | Vault balance, ownerCap/ownerSpent/remaining, decaying accumulator, velocity cap and half-life, and this session's perTx cap, session cap, spent, expiry and revoked status |
| `pay_and_call` | `{ resource, audit, agentVerification }` after the full flow below |
| `get_receipts` | This session's audit JSON records, each re-verified against the chain (`verified` / `rejected` / `pending`). Never raw events |

`pay_and_call` runs these steps:
1. Request the resource and require HTTP 402.
2. Validate the requirement against **local** config: chain, vault, token and decimals, method, and internal consistency.
3. Check the registry: active, and price/version/payee match.
4. Check the session: exists, not revoked, not expired, service allowlisted.
5. Budget preflight: per-tx cap, session cap, owner cap, unused requestId, vault balance.
6. `simulateContract` the exact `pay`, which also catches `VelocityCapExceeded`.
7. Send the transaction (legacy type 0 on Aevum) and wait for success.
8. Retry the provider with the tx hash.
9. Independently re-verify the payment and the audit, and compare the content SHA-256.

A refused payment returns a structured result, not just an error:
```json
{ "blocked": true, "reason": "VelocityCapExceeded", "stage": "simulation",
  "accumulator": "27900", "velocityCap": "30000", "halfLifeSec": 120,
  "estimatedRetryAfterSec": 60, "estimatedRetryAfterIsEstimate": true,
  "remainingSessionBudget": "50000", "remainingOwnerBudget": "50000", "forAmountRaw": "10000" }
```
`estimatedRetryAfterSec` is derived from `halfLife`, assuming no other payments. It is an estimate, not a guarantee. `get_budget` (optionally given `amountRaw`) returns the same fields under `meter`, so an agent can check before paying.

Any failure refuses with a machine-readable `reason` (for example `SessionRevoked`, `ServiceNotAllowed`, `PriceMismatch`, `OwnerCapExceeded`, `VelocityCapExceeded`, `wrong_chain` or `wrong_vault`) and writes a structured telemetry row to `OPS_DB`.

## Signers and security
- `SessionSigner` exposes only `address`. Available implementations:
  - `injectedAccountSigner(account)`: an in-process viem account, used for tests with ephemeral anvil keys;
  - `anvilUnlockedSigner(address)`: anvil's unlocked accounts via `eth_sendTransaction`, so no key is in the process. Chain 31337 only.
  - `keystoreSessionSigner(...)` (`PROOFMETER_SIGNER=keystore`): one Agent Session Key from an encrypted V3 keystore (the `cast wallet` format). It signs **only** tier-0 `PolicyVault.pay` to the configured vault on the configured chain, within a per-payment amount ceiling and a fee ceiling. It refuses message, typed-data and any other transaction, and refuses to load the Owner's key. The keystore and password file are given as paths, must be outside the working directory, and must be mode 600.
- **Live signing is off by default.** On chain 44005 only the keystore signer can sign, and only with `PROOFMETER_ENABLE_LIVE_SIGNING=44005`. There is no private-key or password environment variable, CLI flag or tool input. See [docs/AEVUM_LIVE_MILESTONE1.md](../../docs/AEVUM_LIVE_MILESTONE1.md).
- Tool outputs and errors are single-line, structured and key-free; a test asserts that the key never appears in tool output.

Local Claude Code / Codex Desktop **plugins** that launch this same stdio server (no remote MCP) are documented in [plugins/README.md](../../plugins/README.md). Ordinary plugins set `PROOFMETER_CAPABILITY=plugin_readonly` and `PROOFMETER_SIGNER=readonly`; they register only `list_services`, `get_budget`, and `get_receipts`. `get_receipts` opens an existing `MCP_DB` with `DatabaseSync(path, { readOnly: true })` so committed WAL frames remain visible (`immutable=1` is not used; WAL state is observed with `PRAGMA wal_checkpoint(NOOP)`). `PROOFMETER_SIGNER=readonly` without `plugin_readonly` fails closed before mkdir, bind, WAL, or lease.

## Use with Claude Code / Codex (local anvil)
```bash
pnpm build && pnpm --filter @proofmeter/integration-tests demo:local   # in another terminal
claude mcp add proofmeter-claude -- env PROOFMETER_RUNTIME=claude PROOFMETER_CAPABILITY=owner_live \
  PROOFMETER_SESSION_ADDRESS=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
  PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json \
  PROOFMETER_PROVIDER_URL=http://127.0.0.1:8402 node $PWD/packages/mcp-server/dist/main.js
```
For Codex, configure the same command in its MCP settings with `PROOFMETER_RUNTIME=codex`, `PROOFMETER_CAPABILITY=owner_live` and `PROOFMETER_SESSION_ADDRESS=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`. These are anvil's public dev account addresses, not secrets.
