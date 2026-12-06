# Release checklist: public repository submission

Target submission date: 2026-12-10. Each item needs an Owner check. `[x]` = verified while preparing these materials (2026-12-06, `origin/main` 104c181); `[ ]` = pending.

## Code and scope
- [x] Release target decided: Codex Desktop + Claude Web/Mobile **autonomous payments**. Claude read-only is the contingency only.
- [x] Hosting decided: Cloudflare Workers Free.
- [ ] Merge PR #45 after its security and runtime review (Free-plan subrequest work is ongoing on it).
- [ ] Rebase `feat/claude-session-onboarding` onto #45's final reviewed commit, re-run its tests, then open its PR.
- [ ] If #45 is merged: deploy, set `HOSTED_SIGNER_KEK`/`HOSTED_SIGNER_LIVE_CHAIN`, and confirm the `agent_sessions` migration ran once on production data.
- [ ] Confirm Auth0 defines and grants `proofmeter.pay` (and `proofmeter.read`) for the Claude connector.
- [x] Remote MCP enabled in production; Claude Web and Mobile read-only accepted 2026-12-06 (Owner-reported).
- [x] Read-only acceptance recorded as Owner-reported, without unverified detail (`deployments/evidence/remote-mcp-readonly-acceptance-20261206.json`). Optional: add a sanitized run log if one exists.
- [ ] Owner decision (Cloudflare config, not authorized yet): `HOSTED_MAX_SIGNATURES=1` for the recording. Codex `maxSignaturesPerProcess` is already 1 in the installed descriptor (see DEMO_SCRIPT, fuses).
- [ ] Owner decision (on-chain, not authorized): the DEMO_SCRIPT velocity cap 25,000 / half-life 3,600 s is a proposal only.
- [ ] First live hosted signature succeeds within Workers Free limits.
- [ ] Repack plugins only if plugin source changed since the last repack (#43 repack is current for `main`).
- [ ] Full test run green (`pnpm lint && pnpm typecheck && pnpm test`, `forge test`); note the known `h6-fault-injection` flake if it recurs.

## Acceptance (live, each separately approved)
- [ ] **Required:** one Codex Desktop payment on the tenant vault through the hosted Provider.
- [ ] **Required:** one Claude Mobile payment on the same vault (rehearse on a throwaway session first; the fuse is 1).
- [ ] Optional: Claude Web payment (needs its own session/fuse budget).
- [ ] Dashboard shows both sessions with correct runtime labels and receipts.
- [ ] Optional: Codex refusal at simulation (`VelocityCapExceeded`) or preflight (`SessionCapExceeded`): `not_signed`, no tx, state unchanged. Not shown in the Dashboard.
- [ ] Revoke Claude: on chain, registry `revokedAt`, `hostedKey: deleted`; Claude falls back to read-only.
- [ ] Save sanitized evidence under `deployments/evidence/` (no keys, paths, tokens or journals).

## Repository hygiene
- [x] `LICENSE` (MIT) and `NOTICE` present.
- [x] `.gitignore` excludes `.env*` (except examples), `*.sqlite`, `.proofmeter/`, local demo evidence.
- [x] No tracked file matches common secret names; no hex private key assignments found at HEAD outside tests.
- [x] Full-history secret scan (gitleaks 8.30.1, all refs): no secrets; history unchanged — [SECRET_SCAN_REPORT.md](SECRET_SCAN_REPORT.md). Re-run if commits land before going public.
- [ ] Optional: replace `/Users/<user>/` with `<HOME>` in two Codex migration docs (privacy only).
- [ ] Review `.env.example` and `deploy/local/*.env.example` for real values.
- [ ] Check test fixture keys are Anvil defaults only.
- [ ] Remove or archive stale branches/worktrees not meant to be public; decide on open PRs.
- [ ] Remove the "Repository is currently private" line from the README after switching visibility.
- [ ] Confirm `deployments/evidence/*.json` sanitization statements still hold.
- [x] GitHub Actions `contracts` workflow passes on `main`; README statement updated. TypeScript tests have no CI (local only); say so.

## Documentation
- [ ] README status section updated for the two-host MVP (Claude payment status must match the decision above).
- [ ] Link `docs/release/` from the README (or move content into the README).
- [ ] Remove claims of a live prompt-injection refusal anywhere they appear (not demonstrated live; not part of this release).
- [ ] Viewer accounts for judges configured (`TENANT_VIEWERS`) and tested with a non-Owner login.

## Submission
- [ ] Switch repository visibility to public (Owner action).
- [ ] Record and upload the demo video (DEMO_SCRIPT.md).
- [ ] Submit with links: repository, Dashboard, explorer vault page, video.
