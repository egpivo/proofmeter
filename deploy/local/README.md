# ProofMeter local serving (L0)

This runs the real multi-tenant stack on one machine, in the same shape as the planned VPS: one process per service, each bound to `127.0.0.1`, with all state under one private data root.

| Service | Port | Started from |
|---|---|---|
| Tenant API | 8404 | `packages/tenant/dist/main.js` |
| Provider API | 8402 | `packages/provider-api/dist/server.js`, with `PROOFMETER_PROVIDER_MODE=multi-tenant` |
| Dashboard | 5173 | Vite (`apps/dashboard`). Proxies `/api` and `/ops` to the Tenant API, so they are same-origin for the browser. |

Out of scope: Claude Web payment and server-side signing. Nothing here signs, deploys or sends a transaction.

## One-time setup

1. Build the services:

   ```sh
   pnpm -r --filter @proofmeter/shared --filter @proofmeter/tenant --filter @proofmeter/provider-api build
   ```

   Do not run `pack:plugins`.
2. In Auth0, the Owner configures (public identifiers only; no client secret is used):
   - **SPA application:** Allowed Callback URLs, Allowed Logout URLs and Allowed Web Origins all set to `http://localhost:5173`.
   - **API:** identifier = `AUTH0_AUDIENCE`, signing algorithm RS256, token lifetime ≤ 3600 s.
3. Create the environment file:

   ```sh
   mkdir -p ~/.proofmeter-local && chmod 750 ~/.proofmeter-local
   cp deploy/local/proofmeter-local.env.example ~/.proofmeter-local/local.env
   chmod 600 ~/.proofmeter-local/local.env
   ```

   Then fill it in.

   The launcher refuses inconsistent values:
   - the issuer must be `https://<VITE_AUTH0_DOMAIN>/`;
   - the two audiences must be equal;
   - the chain must be 44005;
   - `SIWE_URI` must be `http://localhost:5173` and `SIWE_DOMAIN` must be `localhost:5173`.

   It also refuses any key that is not a local-serving setting (for example signing or demo-injection variables).

## Run

```sh
node deploy/local/proofmeter-local.mjs check    # env + data directories + file modes
node deploy/local/proofmeter-local.mjs start    # Tenant API -> health -> Provider -> health -> Dashboard -> health
node deploy/local/proofmeter-local.mjs status
node deploy/local/proofmeter-local.mjs stop     # reverse order; SIGTERM, then SIGKILL after 10 s
node deploy/local/proofmeter-local.mjs backup   # consistent online copies
```

To use a different data root, set `PROOFMETER_LOCAL_ROOT`.

Codex: set `PROOFMETER_PROVIDER_URL=http://127.0.0.1:8402` for the local Provider. The committed plugin defaults to that URL already.

**Acceptance run** (real stack, throwaway data root):

```sh
node deploy/local/l0-acceptance.mjs
```

It uses a test-only HTTPS JWKS issuer, so the real JWT verification is exercised without Auth0. Ports 5173, 8402 and 8404 must be free.

## Data root (`~/.proofmeter-local`, everything 0750 / 0640, umask 027)

```
local.env                      0600  settings (never printed)
tenant/                        TENANT_DATA_DIR
  tenants.sqlite               Tenant Registry. journal DELETE. Writer: Tenant API. Reader: Provider (read-only).
  index/<vault>.sqlite         per-vault index. journal DELETE. Writer: Tenant API. Rebuildable from chain.
provider/
  provider.sqlite              quotes / deliveries (WAL). Writer: Provider.
  ops.sqlite                   Provider telemetry (WAL). Writer: Provider. Explicit path, never shared.
  disagreements.sqlite         H6 ledger (WAL). Writer: Provider.
run/                           *.pid, *.log
backups/<timestamp>/           output of `backup`
```

Every database has exactly one writer. The Provider opens the registry read-only and fresh for each check. An existing database or sidecar that grants access to other users, or write access to the group, makes the services refuse to start (F1). Fix it deliberately with `chmod 640`.

**Backup:** `backup` runs `VACUUM INTO` for the registry and the three Provider databases. This is safe while the services are running. Do not `cp` a WAL database.

**Restore:**
1. `stop`.
2. Copy the files back to the paths above with mode 0640.
3. `start`.

Per-vault indexes are not backed up; they are re-indexed from each vault's deployment block.

## Local to VPS mapping

| | Local (L0) | VPS (planned) |
|---|---|---|
| Dashboard origin | `http://localhost:5173` (Vite dev) | `https://proofmeter.egpivo.dev`: static `vite build` served by Caddy |
| `/api/*`, `/ops/*` | Vite proxy → `127.0.0.1:8404` | Caddy → `127.0.0.1:8404` (same origin, no CORS) |
| Provider | `http://127.0.0.1:8402` | `https://provider.proofmeter.egpivo.dev` → Caddy → `127.0.0.1:8402` |
| `SIWE_DOMAIN` / `SIWE_URI` | `localhost:5173` / `http://localhost:5173` | `proofmeter.egpivo.dev` / `https://proofmeter.egpivo.dev` |
| Auth0 URLs | `http://localhost:5173` | add `https://proofmeter.egpivo.dev` |
| `PROOFMETER_TRUSTED_PROXIES` | `127.0.0.1` (Vite proxy) | `127.0.0.1` (Caddy) |
| Data root | `~/.proofmeter-local/{tenant,provider}` | `/var/lib/proofmeter/{tenant,provider}` |
| Users | one local user | `pm-tenant`, `pm-provider`, shared group `pm-data` (registry 0640 group-readable) |
| Process manager | this launcher | systemd units with `UMask=0027`, `Restart=on-failure`, `ProtectSystem=strict`, `ReadWritePaths` limited to the service's own directory; the Provider unit starts `After=` the Tenant API unit |
| Backups | `backup` | the same `VACUUM INTO`, hourly for the registry and `provider.sqlite`, copied off-site |
| Storage | local disk | local persistent block disk (never a network filesystem) |
