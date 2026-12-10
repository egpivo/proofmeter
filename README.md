# ProofMeter

ProofMeter lets several AI agent runtimes spend from one Owner-controlled tUSD8 budget on QDay Aevum Testnet. Each runtime gets its own session key with its own limits, the limits are enforced on-chain by a `PolicyVault` contract, and every successful payment emits a `Receipt` event that anyone can check against the chain.

## What it does

An agent that pays for API calls usually holds either a full wallet key or nothing at all. ProofMeter sits between the two:

- The Owner deploys a `PolicyVault`, funds it with tUSD8 and sets a lifetime `ownerCap`.
- The Owner creates one EOA session key per runtime (for example Codex and Claude). Each session has a per-transaction cap, a lifetime session cap, an expiry and an allowlist of services. Sessions can be revoked; recreating a key bumps its generation so old permissions never carry over.
- One decaying velocity accumulator is shared by all sessions of a vault, so several agents together cannot exceed the Owner's spending rate.
- Providers register services (payee, price, version) in `ServiceRegistry`. The agent calls `PolicyVault.pay()`, which checks every limit, transfers exactly the quoted amount to the payee and emits `Receipt`.
- The Provider serves the resource only after verifying the `Receipt` and token `Transfer` on-chain (HTTP 402 flow). The Owner Dashboard shows budget, sessions and Receipts. Refused attempts never reach the chain; the local ops API can show them, the hosted backend does not record them.

## Architecture

```mermaid
flowchart LR
  Owner -->|deploy, fund, caps, sessions, revoke| Vault[PolicyVault]
  Owner -.->|authorizes session address| Codex[Codex Desktop<br/>local plugin MCP]
  Owner -.->|authorizes session address| Claude[Claude Web/Mobile<br/>remote MCP]
  Provider -->|register service| Registry[ServiceRegistry]
  Vault -.->|reads price, payee, version| Registry
  Codex -->|pay| Vault
  Claude -->|pay| Vault
  Vault -->|Receipt + Transfer| Verify[Receipt verification<br/>Provider and agent]
  Verify --> Dashboard[Owner Dashboard<br/>via ops indexer]
```

The vault never holds or hands out keys. The Owner authorizes a session address on the vault; the runtime that holds the matching private key signs `pay()`, and the vault checks the authorization and limits on every call.

Two runtimes are supported:

- Codex Desktop, through a local plugin that runs the MCP server over stdio and signs with a session key kept on the user's machine.
- Claude Web/Mobile, through a remote MCP endpoint served by one Cloudflare Worker with a SQLite-backed Durable Object (fits the Workers Free plan). The remote MCP is read-only unless the optional hosted session signer is configured; that signer stores the Claude session key sealed with AES-256-GCM under a key-encryption key held as a deployment secret. Owner keys are never held by the Worker.

Before every live signature the signer re-checks that the RPC reports chain id 44005, that the destination is the PolicyVault pinned in `deployments/aevum-testnet.json`, that `eth_getCode` at that address matches the committed runtime expectation, and that the signer is the session bound to the runtime (`packages/mcp-server/src/signing-boundary.ts`).

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/CONTRACT_INTERFACES.md](docs/CONTRACT_INTERFACES.md).

## Repository layout

```text
contracts/              Foundry project: PolicyVault, ServiceRegistry, tests, deploy script
packages/shared         generated ABIs, chain config, payment schema, verifyPayment
packages/provider-api   HTTP 402 Provider (read-only chain access)
packages/mcp-server     MCP tools and the session-key signer with the signing boundary
packages/ops-indexer    event indexer and read-only aggregation API for the Dashboard
packages/tenant         multi-tenant API (vault registration, hosted session keys)
packages/testkit        Anvil launcher and fresh local deployment for tests
packages/evidence-cli   placeholder, not implemented
apps/dashboard          React + Vite Owner Dashboard
apps/cloud-backend      Cloudflare Worker + Durable Object (Tenant API, Provider API, remote MCP)
plugins/                local Codex Desktop and Claude Code plugins
tests/integration       end-to-end tests against local Anvil
deployments/            Aevum deployment record, runtime expectation, sanitized evidence
docs/                   design, deployment, security review, test matrix
```

## Requirements and installation

- Node.js 22.13 or later, pnpm 10
- Foundry 1.5.0 or later (`forge`, `anvil`)

```bash
git clone https://github.com/egpivo/proofmeter
cd proofmeter
git submodule update --init --recursive
pnpm install --frozen-lockfile
(cd contracts && forge build)
pnpm -r build
```

Initialise the submodules recursively. A non-recursive init changes the forge remappings, which changes the compiled bytecode metadata, and the tests that compare against the deployed runtime then fail.

## Development and testing

Contract tests (Foundry). GitHub Actions runs these with `FOUNDRY_PROFILE=ci`:

```bash
cd contracts
forge fmt --check
forge test -vvv
FOUNDRY_PROFILE=ci forge test -vvv   # more fuzz and invariant runs
```

Application tests (TypeScript, Vitest). These are not run in CI:

```bash
pnpm lint
pnpm typecheck
pnpm --filter @proofmeter/shared test          # or any other package
pnpm --filter @proofmeter/integration-tests exec vitest run \
  --exclude test/plugin-readonly-lifecycle.test.ts \
  --exclude test/plugin-stdio-get-budget.test.ts
```

The integration tests start Anvil and need the artifacts from `forge build`. Two of them, `plugin-readonly-lifecycle` and `plugin-stdio-get-budget`, run `plugins/pack.mjs` and rewrite the packed plugins in the working tree, which is why they are excluded above. `pnpm test` at the root runs every package's tests, including those two.

To run the stack locally against Anvil:

```bash
pnpm --filter @proofmeter/integration-tests demo:local   # Anvil on :8545 + fresh deployment -> .proofmeter/local-*.json
PROOFMETER_PROVIDER_MODE=single-vault PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json \
  node packages/provider-api/dist/server.js
PROOFMETER_NETWORK_JSON=$PWD/.proofmeter/local-network.json \
  PROOFMETER_SESSION_LABELS="$(cat .proofmeter/local-labels.json)" node packages/ops-indexer/dist/main.js
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev
```

Local Anvil runs use fresh deployments and ephemeral accounts. They exercise the same code paths but do not reproduce the live Aevum transactions listed below.

See [packages/mcp-server/README.md](packages/mcp-server/README.md), [plugins/README.md](plugins/README.md) and [apps/cloud-backend/README.md](apps/cloud-backend/README.md) for running each runtime.

## Aevum Testnet deployment

QDay Aevum Testnet, chain id 44005, native gas token tQDAY. RPC `https://rpc-test.qday.info`, explorer `https://explorer-test.qday.info/`.

Canonical reference deployment, recorded in `deployments/aevum-testnet.json` and pinned by the single-vault signing boundary:

| Item | Address |
|---|---|
| PolicyVault | [`0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`](https://explorer-test.qday.info/address/0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0) |
| ServiceRegistry | [`0x30a000e602a501AF028249F928a43C5ecBE04EB7`](https://explorer-test.qday.info/address/0x30a000e602a501AF028249F928a43C5ecBE04EB7) |
| tUSD8 (6 decimals, upgradeable proxy, not deployed by this project) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |

- Deployed 2026-11-23 in block 3,900,780 by the Owner `0x2C58AfB04FD526618F06006C39EE5923b546C716`.
- Source commit `a2f6e44897502cd1d6030ac80fac47762f2455e5`; contract sources unchanged since `65f0b79`. Solc 0.8.24, optimizer 200 runs, EVM `shanghai`.
- The deployed runtime bytecode was matched locally against a build at the source commit ([deployments/aevum-testnet.runtime.json](deployments/aevum-testnet.runtime.json)).

Recorded live transactions on this vault (historical runs; each document lists its own transactions):

- 2026-11-23: contract-level smoke test signed by the Owner with `cast` (register, deposit, caps, sessions, three payments, revocation). [docs/SMOKE_TEST_PLAN.md §8](docs/SMOKE_TEST_PLAN.md)
- 2026-11-27: M1, the first application-level payment (MCP client, Provider HTTP 402, session signer, `pay`), tx [`0xc50573fd…4ee9`](https://explorer-test.qday.info/tx/0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9). [docs/AEVUM_LIVE_MILESTONE1.md](docs/AEVUM_LIVE_MILESTONE1.md)
- 2026-11-27 onwards: earlier multi-payment demo, archived in [docs/archive/](docs/archive/AEVUM_FULL_DEMO_HISTORY_2026-11-27.md); sanitized evidence in [deployments/evidence/aevum-full-demo-evidence.json](deployments/evidence/aevum-full-demo-evidence.json).
- 2026-12-01: two-payment demo (one Claude, one Codex payment). [docs/AEVUM_FULL_DEMO_PLAN.md](docs/AEVUM_FULL_DEMO_PLAN.md)

Demo tenant vault. The demo and the most recent Dashboard payments use a second PolicyVault, deployed by its Owner through the Dashboard (multi-tenant mode). It shares the token and `ServiceRegistry` above but has its own Owner, caps and sessions, so its addresses differ from the reference deployment:

| Item | Address |
|---|---|
| PolicyVault (demo tenant) | [`0x1B4ecd08476f2CD15Fea2686255556C35e47D249`](https://explorer-test.qday.info/address/0x1B4ecd08476f2CD15Fea2686255556C35e47D249) |
| Owner | `0x3dCe28873Fe151475D01522BA242C0859800d8aE` |

Its `owner()`, `token()` and `registry()` were read from the chain on 2026-12-10, and its runtime code size equals the reference vault's. Before every signature the tenant signing boundary checks its deployed code against the committed build with the tenant's own immutables. No deployment record for this vault is committed under `deployments/`.

Full record: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [deployments/aevum-testnet.json](deployments/aevum-testnet.json).

## Security model

- The Owner key deploys the vault, funds it, sets caps and creates or revokes sessions. Dashboard transactions are signed in the Owner's own browser wallet.
- A session key can only call `pay()`. For one payment the on-chain bound is `min(perTxCap, sessionRemaining, ownerRemaining, velocityHeadroom)`, further limited by the vault balance. Loss through one session is bounded by its remaining session cap; loss across all sessions by the remaining `ownerCap`. The velocity cap is a decaying rate limit, not a lifetime cap.
- Expiry and revocation are checked on-chain on every payment.
- The signer refuses to sign unless the signing boundary checks above pass, so a misconfigured RPC or a different contract at the vault address does not get a signature.
- The Provider holds no signing authority. It verifies a payment from chain data only (successful tx to the vault, exactly one matching `Receipt`, exactly one matching `Transfer` to the payee) and, on Aevum, cross-checks the settlement against the explorer before delivering.

What a `Receipt` proves: a session key authorised by the vault paid a specific amount to a specific payee for a specific service, request id and service version, within the limits in force. It does not prove that the Provider delivered the resource or that the data was correct; `dataWatermark` is a reference, not a proof. Failed transactions emit nothing, so blocked attempts are recorded off-chain and labelled as such.

This design bounds the damage a compromised agent or MCP process can do. It is not Byzantine fault tolerant and does not isolate processes running as the same OS user. A hosted Claude session key is only as safe as the Worker deployment and its key-encryption secret.

Details: [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md), [docs/HARNESS_ENGINEERING.md](docs/HARNESS_ENGINEERING.md), [docs/EIP712_OWNER_REVIEW.md](docs/EIP712_OWNER_REVIEW.md).

## Known limitations

- Testnet only. tUSD8 is a test token and an upgradeable proxy; a token change that breaks exact transfers makes payments revert (`TokenTransferMismatch`).
- Contract source is not verified on the Aevum explorer. The deployed bytecode was matched locally against the source commit instead.
- No external security audit. Review was internal, plus Slither and Aderyn static analysis ([docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)).
- A `Receipt` does not guarantee that the Provider's data was correct.
- The live deployment runs tier 0 only (no attestor configured).
- Not yet exercised on Aevum: a live H6 lost-acknowledgement recovery, and an on-chain refusal such as `VelocityCapExceeded` triggered by an agent. These paths are tested on local Anvil and, for the refusal, on an Aevum fork.
- The hosted Claude signer has no recorded live payment on Aevum in this repository; it is tested on local Anvil and in workerd against an Aevum fork.
- GitHub Actions runs the contract tests only; the TypeScript tests are run locally.

More: [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md), [docs/COMPAT_IMPACT_LIMITATIONS.md](docs/COMPAT_IMPACT_LIMITATIONS.md).

## Demo data

The public demo view (`?view=demo`) shows three evidence fixtures committed under `apps/dashboard/public/demo/`: a replay of recorded Aevum transactions, an Aevum fork rehearsal and a local Anvil run. They are fixtures, not live feeds. Live payments can be checked independently on the Aevum explorer from the addresses above.

Hosted Claude payment execution is disabled in the current deployment. Claude Web/Mobile connect through the remote MCP with read-only access to budgets and receipts; the hosted signer stays off unless `HOSTED_SIGNER_KEK` is configured.

The demo scenario is described in [docs/DEMO_RUNBOOK.md](docs/DEMO_RUNBOOK.md) and [docs/AEVUM_FULL_DEMO_PLAN.md](docs/AEVUM_FULL_DEMO_PLAN.md).

## Documentation

- [ARCHITECTURE](docs/ARCHITECTURE.md): contract layers and application layer
- [CONTRACT_INTERFACES](docs/CONTRACT_INTERFACES.md), [STORAGE_LAYOUT](docs/STORAGE_LAYOUT.md)
- [DEPLOYMENT](docs/DEPLOYMENT.md), [AEVUM_VERIFICATION](docs/AEVUM_VERIFICATION.md), [WALLET_SETUP](docs/WALLET_SETUP.md)
- [SECURITY_REVIEW](docs/SECURITY_REVIEW.md), [HARNESS_ENGINEERING](docs/HARNESS_ENGINEERING.md)
- [TEST_MATRIX](docs/TEST_MATRIX.md), [SMOKE_TEST_PLAN](docs/SMOKE_TEST_PLAN.md)
- [ROADMAP](docs/ROADMAP.md), [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md)

## License

The original code in this repository is released under the MIT License; see [LICENSE](LICENSE). Third-party components, including the Git submodules under `contracts/lib/`, keep their own licenses; see [NOTICE](NOTICE).
