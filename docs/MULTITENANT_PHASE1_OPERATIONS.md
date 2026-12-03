# Multi-tenant Phase 1: operating restrictions and accepted limitations

Scope: Codex multi-tenant payment (tenant API, Provider in `multi-tenant` mode, Owner Dashboard).
Claude Web remote MCP payment and server-side session-key custody are **not** part of Phase 1.

## Operating requirements (security closure)

| Area | Requirement |
|---|---|
| File permissions (F1) | Both services set umask `027` at startup. New files are created `0640` and new directories `0750`. At startup each service checks every existing database and its `-journal`, `-wal` and `-shm` files. A file that grants any access to other users, or write access to the group, is **refused and never chmod-ed**. Fix the mode deliberately (e.g. `chmod 640`). The Provider also checks the tenant registry it reads. Databases created before this change with mode `0644` must be fixed before upgrading. |
| Deployment finality (T5) | A vault deployment is registered only once its block is at or below **both** the RPC's `finalized` block (or `safe` if `finalized` is unsupported) and `head − 11` (12 confirmations). Only the 12-confirmation floor applies when neither tag is supported. The canonical block hash is recorded. |
| Startup re-verification (T5) | Each process re-verifies every registered deployment before it syncs that vault's index: receipt, contract address, deployer, finality, canonical block hash, and runtime. **Invalid** (missing, failed, not final, not canonical, wrong runtime): the vault is suspended. `/ops` answers `503 deployment_unverified`, and the Provider no longer treats the vault or its sessions as registered. **Moved** (same transaction, different final block): the registry is updated and the vault's index is deleted and rebuilt. **RPC unavailable**: nothing changes and the vault is not synced until it verifies. Suspended vaults are checked again on every pass and restored automatically once they verify. |
| Pinned Dashboard identity (D2) | The Dashboard build pins chain 44005, tUSD8, the ServiceRegistry, the creation-code hash, the masked runtime hash and the immutable layout. The deploy info from the server is only compared against these, never used. Before every Owner policy transaction, the vault is re-verified through the Owner's own wallet RPC: chain, runtime, every immutable, and `owner()`/`token()`/`registry()`. A Dashboard built for any other chain refuses to start the tenant flow. `tests/integration/test/security-closure.test.ts` fails if the pins drift from the H2 constants. |
| Provider mode (P1/P3) | `PROOFMETER_PROVIDER_MODE` is required. A `single-vault` Provider never issues a tenant-bound quote: vault and session headers are ignored and not stored, and the shipped agent refuses a quote for another vault before signing (`wrong_vault`). It refuses to settle a tenant-bound quote found in its store (`409 tenant_bound_quote_unsupported`) before any payment verification. |
| Auth availability (T4) | If the Auth0 key set cannot be obtained (timeout, network error, non-200 response, malformed JWKS), the API answers `503 auth_unavailable`. Anything caused by the token itself is `401`. |
| Conflicts (T2) | Unique-constraint races answer `409` with a stable code. The codes are `vault_already_registered`, `deploy_tx_already_registered`, `session_already_registered`, `active_session_exists`, `owner_in_use`, `tenant_conflict`, `challenge_conflict` and `conflict`. |

## Accepted Phase 1 limitations

**I1: legacy indexer totals.** The old non-rewinding `EventIndexer` mode can count totals twice if the same database is pointed at another deployment. The hosted tenant service always runs the rewind indexer with one database per vault. Each database is bound to its chain and vault, and T5 deletes it whenever the deployment identity changes.
- Operational restriction: never share an index database between vaults, and never run the legacy CLI against a tenant index directory.

**I2: receipts indexer exits on transient errors.** `receipts-indexer` is a legacy single-vault CLI. The hosted tenant API does not use it; its sync loop logs per-vault errors and retries on the next pass.
- Operational restriction: if the CLI is used for the legacy demo, run it under a supervisor that restarts it. It is not part of the public deployment.

**I3: deploy block cache.** Folded into T5: the cached deployment block is corrected and the index rebuilt when re-verification finds the deployment in another final block.

**Other residuals** (reported in earlier rounds and unchanged):
- Onboarding progress is stored per browser.
- The rate limiters are in-memory and single-process.
- About 604,800 issued-quote rows at steady state.
- A first claim made more than 7 days after the quote gets `unknown_request_id`.
- The H5 explorer call relies on its transport timeout.
- The legacy `ops-indexer` CLI does not apply the F1 file checks.
