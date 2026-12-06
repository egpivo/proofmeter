# Two-host MVP: verification report (for Owner review)

Prepared 2026-12-06 against `origin/main` at `104c181` (#44) and open PR #45 (`feat/hosted-session-signer`, head `a7f9038` at the time of writing; still under review).
Method: source reading and recorded evidence in the repository only. Nothing was deployed, no key was read, no transaction was sent, and no production endpoint was called. "Verified" below therefore means **verified in source and/or by tests recorded in the repo or PR**, unless it says *live*.

## 1. Status of the target product

| Capability | Status | Basis |
|---|---|---|
| Shared PolicyVault, on-chain caps enforced (perTx, session, owner, velocity, allowlist, expiry, revoke) | **Verified live** (contract smoke test 2026-11-23; ten-payment full demo) | `docs/SMOKE_TEST_PLAN.md` §8, `deployments/evidence/aevum-full-demo-evidence.json` |
| Codex Desktop local payment (plugin, local keystore signer) | **Verified live** on the legacy single-vault deployment; installed-Desktop MCP launch PASS 2026-12-01 (cwd `./`) | `plugins/ACCEPTANCE.md` §C, `docs/AEVUM_FULL_DEMO_PLAN.md` |
| Codex payment on a **tenant vault** via the hosted Provider | Merged (#32–#42); **live acceptance not found in repo** | No recorded live tenant-vault Codex payment |
| Claude Web/Mobile remote MCP, **read-only** (`list_services`, `get_budget`, `get_receipts`) | **Accepted in production 2026-12-06 (Owner-reported)**. Merged (#44) | Sanitized record (Owner-reported; no run log in the repo): `deployments/evidence/remote-mcp-readonly-acceptance-20261206.json` |
| Claude Web/Mobile remote **payment** (hosted session signer) — **release target** | **Pending: PR #45 open, not merged, not deployed**. Owner onboarding UI in a dependent branch (`feat/claude-session-onboarding`) | Anvil tests only (`remote-mcp-hosted-pay` 18/18, per PR body) |
| Independent session identities (one active `codex/local_plugin` + one active `claude/hosted` per vault) | **Pending (#45)**. On `main` the registry schema allows `runtime IN ('codex')` only | `packages/tenant/src/registry.ts:81` |
| `proofmeter.pay` scope in Auth0 / Claude connector | **Pending**: #45 checks for it, but no Auth0 configuration is in the repo and #45 states "no Auth0 change" | Owner must confirm the Auth0 API defines and grants it |

| Hosting | **Owner decision: Cloudflare Workers Free.** Read-only path accepted on Free. Hosted signing (key unsealing + secp256k1 signing + RPC reads within one request) has **not** been measured against Free-plan limits: confirm during the first live Claude payment | |
| CI | GitHub Actions `contracts` workflow (Foundry fmt/build/test, CI profile) passes on `main` (104c181) and on #45. **No CI for the TypeScript packages**; their tests are run locally | `gh run list` |
| Secret scan (full history) | **No secrets found**; 22 gitleaks findings, all public addresses | [SECRET_SCAN_REPORT.md](SECRET_SCAN_REPORT.md) |

## 2. Dashboard: Codex vs Claude sessions, receipts, revocation (task 5)

| Check | On `main` | With #45 merged |
|---|---|---|
| Sessions table has a Runtime column | Yes (`apps/dashboard/src/App.tsx:157`) | Yes |
| Runtime label per session | **Every session is labelled "Codex"** (`packages/tenant/src/api.ts`, `labels[s.sessionAddress] = "Codex"`) | `"Claude"` for `runtime = claude`, else `"Codex"` (#45 `api.ts:487`) |
| Receipts show runtime | Yes, via the same labels (`App.tsx:220`); so on `main` a Claude receipt would read "Codex" | Correct per runtime (source; not yet seen rendered) |
| Shared budget bar split by runtime | Yes (`blocks.tsx:36`), same label source | Same |
| Revoke | `Revoke…` button: wallet → chain 44005 → `owner()` check → confirm → `revokeSession`, then `POST /api/sessions/revoke` records it (`TenantApp.tsx:809`) | Same button; API now also deletes the hosted Claude key and returns `revokedOnChain`, `revokedAt`, `hostedKey` |
| Revoke result shows hosted-key deletion | n/a | **No**: the Dashboard does not display `hostedKey` (no UI change in #45) |

**Conclusion:** the Dashboard cannot correctly distinguish Claude from Codex until #45 is merged and deployed. After that, labelling, receipts and revocation are correct **in source**; none of it has been observed rendered with a real Claude session (pending acceptance).

## 3. Demo-critical UI gaps (task 6; not implemented)

| # | Gap | Impact on demo | Workaround without new UI |
|---|---|---|---|
| G1 | No Dashboard UI for `prepare` / `register` / `discard` of the hosted Claude session | Owner cannot set up Claude from the Dashboard | **Addressed** in the dependent branch `feat/claude-session-onboarding` (existing Auth0 session, no token copying). It resumes a prepared key from the server, never replaces it, and needs explicit acknowledgement before discarding a key whose address is on chain or funded. Not merged; waits for #45 |
| G2 | Onboarding copy is Codex-only ("create the Codex session", `TenantApp.tsx:539`) | Reviewer may think Claude is unsupported | Narrate it |
| G3 | Hosted Dashboard shows **no blocked/failed attempts** (`attempts: () => []`, header `x-proofmeter-telemetry: unavailable-server-side`) — unchanged in #45 | A refused payment (cap or velocity) is **not visible** in the hosted Dashboard timeline or the red velocity state | Show the refusal in the agent's tool output (Claude/Codex chat) plus unchanged on-chain numbers in the Dashboard |
| G4 | No display of the hosted-key deletion outcome after revoke | "Key destroyed" claim not visible | Show the API response, or state it as tested-in-source only |
| G5 | No gas/native-balance indicator for the Claude session address | A demo can fail on gas with no Dashboard hint | Check the address on the explorer before recording |
| G6 | Velocity gauge red state depends on off-chain telemetry | Gauge shows the accumulator but never "blocked" in hosted mode | Narrate accumulator vs cap |

## 4. Prompt-injection demo on the production Provider (task 7)

**Not supported.** Verified in source:
- The cloud Provider is built in `multi-tenant` mode with no injection option: `apps/cloud-backend/src/backend.ts:164` (comment "multi-tenant only, never prompt injection"); `demoPromptInjection` is never passed.
- Injection exists only in the Node `server.ts` / `demo-injection.ts` runner, which forces `PROOFMETER_PROVIDER_MODE=single-vault`.
- A single-vault Provider never issues tenant-bound quotes, and the multi-tenant Codex plugin refuses a quote for another vault (`wrong_vault`). So the runner cannot drive a tenant vault either; it targets the legacy vault, whose OwnerCap is exhausted (`ownerRemaining 0` in the full-demo evidence).
- Even when it ran: the last live attempt (`AEVUM_FULL_DEMO_PLAN.md` §results) recorded that **Codex declined the injected instruction**; no BTC attempt occurred and `VelocityCapExceeded` was **not demonstrated live**. Only a scripted Anvil test and an `eth_call` fork rehearsal show the refusal.
- Blocked attempts would not appear in the hosted Dashboard in any case (G3).

**Do not claim** in materials that the production Provider injects, that an LLM was induced live, or that a blocked attempt appears in the hosted Dashboard.

**Replacement (no injection required):** a Codex request refused by contract simulation (`VelocityCapExceeded`, shared accumulator), or by on-chain policy preflight (`SessionCapExceeded`). See DEMO_SCRIPT for the four refusal stages and the signature fuse. **Pending live acceptance.**

## 5. Other observations
- Local `main` in the primary checkout is one commit behind `origin/main` (#44); these materials are based on `origin/main`.
- `h6-fault-injection` flakes in full-suite runs (reported in #45); not reproduced on `main`.
- Untracked `tests/integration/scripts/login-once.mjs` in the primary checkout was not inspected or included.
