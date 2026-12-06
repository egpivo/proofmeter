# Git history secret scan (2026-12-06)

**Result: no secrets found. History was not modified.**

## Scope and method
- Repository: all refs (`git log --all`), 204 commits, ~15.1 MB scanned.
- Tool: gitleaks 8.30.1, default rules, `--redact`. Raw report kept outside the repository.
- Additional pattern searches over the full history patch: private-key assignments (`private key` / `PRIVATE_KEY` / `--private-key` followed by 64 hex), password assignments, personal paths, email addresses.

## Findings
| # | Rule | Files (commits) | Value | Verdict |
|---|---|---|---|---|
| 1 | generic-api-key ×20 | `packages/shared/src/config.ts`, `packages/mcp-server/src/signing-boundary.ts`, `apps/dashboard/src/tenant/pinned.ts`, `plugins/*/server/mcp-server.mjs`, `plugins/shared/dist/mcp-server.mjs`, `deployments/evidence/aevum-m1-claude-payment.json` | `token: "0x4565…3483"` | **False positive.** Public tUSD8 token contract address (the key is named `token`) |
| 2 | generic-api-key ×2 | `docs/AEVUM_FULL_DEMO_PLAN.md` (historical), `docs/archive/AEVUM_FULL_DEMO_HISTORY_2026-11-27.md` | `PROOFMETER_SESSION_ADDRESS="0xEbE5…"` | **False positive.** Public session address. The same line references a keystore path and a password **file path** under `<HOME>`, not their contents |

Other searches:
- Private-key assignments with a 64-hex value: **0**.
- Password assignments: only `( umask 077; IFS= read -rs … )` shell snippets that read a password typed at the terminal; no stored value.
- Emails: commit-author addresses (expected in public git metadata), `@cursor.com`/`@github.com` bot authors, `p@x.test` (test fixture), and a `us…@proofmeter.egpivo.dev` example in docs. No third-party personal data.

## Low-severity notes (privacy, not secrets)
- The local macOS username appears as `/Users/<user>/` in `docs/CODEX_MIGRATION_M2_RUN_SHEET.md` and `docs/CODEX_MIGRATION_READINESS.md` at HEAD, and in earlier versions of `docs/AEVUM_FULL_DEMO_PLAN.md`. Optional: replace with `<HOME>` in a normal commit. Older history keeps it; that's acceptable unless you decide otherwise.
- Commit author emails will be public. Use GitHub's noreply address for future commits if you prefer.

## Not covered
- Submodules (`contracts/lib/*`) are third-party and weren't scanned.
- Untracked or ignored local files (`.env`, keystores, `~/.proofmeter`) aren't in git and weren't read.
- Re-run before switching the repository to public if new commits land: `gitleaks git . --log-opts="--all" --redact`.
