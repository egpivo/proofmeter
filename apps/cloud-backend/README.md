# ProofMeter cloud backend (Cloudflare Workers, Free plan)

One Worker (thin router) and one SQLite-backed Durable Object (`ProofMeterBackend`). The Durable Object runs the **existing** Tenant API (`@proofmeter/tenant`) and Provider API (`@proofmeter/provider-api`), composed like their Node entry points. The Dashboard stays on Netlify.

## What is different from the Node services

Only the runtime-incompatible modules are replaced, at build time (`alias` in `wrangler.jsonc`):

| Module | Replacement | Why |
|---|---|---|
| `fastify` | `src/shims/fastify.ts` (same API subset) | Fastify's router compiles code with `new Function`, which Workers forbid |
| `node:sqlite` | `src/shims/sqlite.ts` on the Durable Object's SQLite | No files or native SQLite in Workers. Each database path is its own namespace, so per-vault indexes stay separate |
| `node:fs` | `src/shims/fs.ts` | Database files are virtual; POSIX modes (F1) are replaced by Cloudflare account access control |

Transactions use `atomic()` from `@proofmeter/shared`: `transactionSync()` in the Durable Object, and `BEGIN`/`COMMIT` on Node (unchanged).

The T5 re-verification and per-vault indexing loop runs on a Durable Object **alarm** every `SYNC_INTERVAL_SEC`, instead of `setInterval`.

## Acceptance

```
pnpm --filter @proofmeter/cloud-backend test:acceptance
```

This runs the existing tenant, provider-api and ops-indexer test suites against the adapters with the Durable Object storage rules emulated. `test/adapters.test.ts` proves the adapters are in use. Five host-only tests are excluded by name; the reasons are in `vitest.acceptance.config.ts`.

## Configuration

- `vars` (in `wrangler.jsonc`, public): `SIWE_DOMAIN`, `SIWE_URI`, `TENANT_CORS_ORIGINS`, `SYNC_INTERVAL_SEC`.
- Optional: `TENANT_VIEWERS`, `PROOFMETER_RPC_URL`.
- Secrets: `wrangler secret put AUTH0_ISSUER` and `wrangler secret put AUTH0_AUDIENCE`. These are public Auth0 identifiers, kept out of the repository.
- **No private keys exist in this Worker.** Owner transactions are signed in the browser; the agent session key stays in the Desktop plugin.

## Deploy

Dedicated ProofMeter account, `workers.dev` only:

```
pnpm -r --filter "./packages/*" build
cd apps/cloud-backend && npx wrangler deploy
```

Cloudflare Workers Builds (GitHub CI/CD):
- Root directory: `apps/cloud-backend`
- Build command: `cd ../.. && pnpm install --frozen-lockfile && pnpm -r --filter "./packages/*" build`
- Deploy command: `npx wrangler deploy`
- Production branch: `main`
