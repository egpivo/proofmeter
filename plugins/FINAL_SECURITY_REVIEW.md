# Final plugin security review (`plugin-hardening`)

**Superseded for merge.** This note recorded the 2026-11-28 packaging gate. Owner CONDITIONAL APPROVE requires the later one-session-one-journal fix on this branch (`970c756` and follow-ups): canonical `~/.proofmeter/sessions` only, plugin fail-closed until journal migration, no second binding under `plugin-data`. Do not treat the merge recommendation below as current.

Date: 2026-11-28. Scope: Claude Code and ChatGPT Desktop Codex plugins as packaged. No merge, push, marketplace publish, live signing, payments, keystore reads, or permission changes.

## Verdict

| Gate | Result |
|---|---|
| Application acceptance (`get_budget` only) | **PASS** (Owner-observed; see [ACCEPTANCE.md](ACCEPTANCE.md)) |
| Readonly isolation of ordinary plugin | **PASS** |
| Packed artifacts vs source | **PASS** (identical after `pnpm pack:plugins`) |
| Automated tests | **PASS** (exact counts below) |
| Payment / live-signing through ordinary plugin | **PASS** (disabled; not weakened) |
| Public marketplace / merge / push | not performed |

**Merge recommendation:** **APPROVE** merge of `plugin-hardening` for local plugin packaging. Ordinary plugins are read-only MCP (`get_budget`). Live payments remain Owner per-run `--mcp-config` only. Do not publish to a public marketplace in this merge.

This is **not** a payment-acceptance or Aevum-spend review.

## Exact bundle SHA-256

After `pnpm pack:plugins` (identical bytes in all three copies):

```text
cef3db960d31553d9d72cb15ffdec5b2ee127281ee9a8022d2b0fde201ff5cc7  plugins/shared/dist/mcp-server.mjs
cef3db960d31553d9d72cb15ffdec5b2ee127281ee9a8022d2b0fde201ff5cc7  plugins/claude-code/server/mcp-server.mjs
cef3db960d31553d9d72cb15ffdec5b2ee127281ee9a8022d2b0fde201ff5cc7  plugins/codex/server/mcp-server.mjs
```

Launcher / env copies (source `plugins/shared/` = both `server/` trees):

```text
7af40e5ede774d3775ed89e82a54c5ff6e0d62178e1f5e2b678f8f12a721079b  launch.mjs
99fa174d01dd7cee12dcd78fd12997d40d125cc3fc78d354376b46ab7da53f89  plugin-env.mjs
```

Bundle contains `readOnlyPluginSigner` and `if (mode === "readonly")`. Packer refuses `process.env.PROOFMETER_ENABLE_LIVE_SIGNING=` assignment. Grep of the bundle finds that string only in a refusal error message.

## Isolation (inspected)

| Control | Finding |
|---|---|
| `launch.mjs` | Runtime `claude`/`codex` only; Node ≥ 22.13; `isolatePluginEnv`; `chdir($HOME)`; import bundled `mcp-server.mjs`. Not used by `--mcp-config`. |
| `plugin-env.mjs` | Deletes `PROOFMETER_ENABLE_LIVE_SIGNING`, `PROOFMETER_SIGNER`, keystore path/password file, max payment/fee; then **sets** `PROOFMETER_SIGNER=readonly`. |
| Claude `.mcp.json` | `node` + `${CLAUDE_PLUGIN_ROOT}/server/launch.mjs claude`. No signer/keystore/`user_config` env. |
| Codex `mcp.json` | stdio; args `codex`; env only `PROOFMETER_PLUGIN_SESSION_FILE=${PLUGIN_DATA}/session.json`. No `env_vars`. |
| Manifests | v0.3.0; Codex `requires_local_executor: true`. Claude `userConfig` is public address/paths only and is **not** interpolated in `.mcp.json` (`--plugin-dir` does not apply `pluginConfigs`). |
| Journals | Absolute paths; not under `PLUGIN_ROOT`; defaults `$HOME/.proofmeter/mcp-<runtime>.sqlite`, `ops.sqlite`, `disagreements-<runtime>.sqlite`. Session file may set `mcpDb`/`opsDb`. Binding `bindSessionDatabase` unchanged. |
| Signer | Plugin: `readOnlyPluginSigner` — `assertChainAllowed` throws on every chain; account sign/broadcast throws. Per-run MCP: still `anvil-unlocked` / `keystore` via `child-env.ts`. |
| Secrets | Session file rejects keys named like key/password/secret/private. Pack scan skips only the generated bundle for PEM/`"password"` heuristics. Dummy keystore files in hostile tests are not read. |
| Broadcast | Integration Anvil RPC spy: plugin `pay_and_call` does not send `eth_sendTransaction` / `eth_sendRawTransaction`. |

## Remaining limitations

1. **Codex Desktop restricted FS.** WAL/`CREATE TABLE` on journals under `$HOME/.proofmeter` needs a Desktop write grant for that directory. POSIX modes on the files were already owner-writable.
2. **`${PLUGIN_DATA}`.** If unexpanded, fallback is `$HOME/.proofmeter/plugin-sessions/codex.json`.
3. **SQLite writes on read tools.** `get_budget` still opens WAL journals. Readonly *signer* ≠ read-only *database*.
4. **`pay_and_call` remains listed** on the MCP server. Ordinary plugin refuses sign/broadcast; agents must not treat the tool name as payment capability.
5. **No Claude Desktop / Codex CLI TUI plugin path.** Codex CLI is not the control surface.
6. **Default `OPS_DB`** is `$HOME/.proofmeter/ops.sqlite` unless the session file sets `opsDb`. Live demo telemetry may use a different file.
7. **Uninstall** does not delete `$HOME/.proofmeter` journals (intentional).

## Test results (this audit)

| Command | Result |
|---|---|
| `pnpm pack:plugins` | PASS (esbuild 2.4mb ESM) |
| `pnpm test:plugins` | PASS — 1 file, **9** tests |
| `pnpm --filter @proofmeter/mcp-server test` | PASS — 2 files, **7** tests |
| `pnpm --filter @proofmeter/mcp-server typecheck` | PASS |
| `pnpm --filter @proofmeter/integration-tests typecheck` | PASS |
| `pnpm --filter @proofmeter/integration-tests test` | PASS — **13** files, **154** tests, ~29s |

Included in the integration run:

- Plugin stdio `get_budget` (Claude and Codex bundles, distinct journals)
- Hostile parent live-signing env (dummy keystores untouched; plugin cannot sign)
- Plugin cannot sign on chain 44005
- Journals not written under `PLUGIN_ROOT`
- Anvil RPC spy: `get_budget` works; `pay_and_call` sends no broadcast methods
- Per-run `childEnv` still forwards live-signing **names** for `--mcp-config` (not the plugin)

## Stop

Waiting for Owner approval. No merge, push, marketplace publish, or repair beyond documentation in this audit.