# Plugin compatibility report

Validated against local runtimes on 2026-11-28 (packaging implementation). Phone Remote Control was **not** re-tested here.

| Surface | Installed | Plugin format used | Result |
|---|---|---|---|
| Claude Code CLI | 2.1.153 | `.claude-plugin/plugin.json` + `.mcp.json` + `skills/` | Manifest layout matches [Create a plugin](https://code.claude.com/docs/en/plugins/create) and [plugin-provided MCP](https://code.claude.com/docs/en/mcp). Load with `--plugin-dir` (no user MCP write). |
| Claude Desktop | not installed | same | Not tested |
| Codex CLI | 0.172.0 | n/a for Desktop-only stdio | CLI TUI remote is unsupported by vendor; plugin targets Desktop |
| Codex.app | 260202.0859 | root `plugin.json` (Agent Plugins 1.0.0) + `mcp.json` stdio | Schema: https://agent-plugins.org/schemas/1.0.0/plugin.schema.json and mcp.schema.json. `requires_local_executor: true`. Not submitted to any public directory. |

## Same server, two processes

Both plugins launch the **same** esbuild bundle of `packages/mcp-server/src/main.ts`. `launch.mjs` sets `PROOFMETER_RUNTIME` to `claude` or `codex`. **One session address → one journal**, bound only in `$HOME/.proofmeter/sessions`. Plugin and live MCP must share that binding. The plugin never writes a second registry under `plugin-data`.

## Independent of the monorepo at runtime

`node plugins/*/server/mcp-server.mjs` is a single ESM file (workspace `@proofmeter/shared`, MCP SDK, viem, zod bundled). Requires Node ≥ 22.13 (`node:sqlite`).

## Known limitations

1. **Codex session address.** Portable `mcp.json` sets `PROOFMETER_PLUGIN_SESSION_FILE` to `${PLUGIN_DATA}/session.json` (schema-legal `env` string). Expansion of `${PLUGIN_DATA}` on Codex.app **must be observed on Desktop**; it is not assumed. Fallback: `$HOME/.proofmeter/plugin-sessions/codex.json`. Default stdio env does not include `PROOFMETER_SESSION_ADDRESS`.
2. **Claude userConfig interpolation.** `--plugin-dir` plus `--settings pluginConfigs` does **not** set `${user_config.session_address}` (observed Claude Code 2.1.153: "Plugin option session_address isn't set"). `.mcp.json` therefore has no `user_config` env. Session + optional `mcpDb` come from `$HOME/.proofmeter/plugin-sessions/claude.json`. `/plugin manage` remains unused for `--plugin-dir` print sessions.
3. **Journals (plugin SQLite)** default to `$HOME/.proofmeter/plugin-data/<runtime>/` (Owner-precreated, mode 0700, process uid). Relative paths, `PLUGIN_ROOT`, parent-dir symlinks, WAL/SHM/journal sidecars that are symlinks or hardlinks are refused. **Canonical bindings** stay in `$HOME/.proofmeter/sessions` (plugin read-only). Until Owner migrates the live Codex journal into `plugin-data/codex` and updates that **one** binding, the plugin fail-closes. Live `--mcp-config` still create-once binds there and keeps shared live OPS/indexer files.
4. **Plugin launch vs live run.** Ordinary plugin `launch.mjs` deletes live-signing/keystore env and sets `PROOFMETER_CAPABILITY=plugin_readonly` plus `PROOFMETER_SIGNER=readonly` (no sign/broadcast/lease). Shipped tools: `list_services`, `get_budget`, `get_receipts`. Per-run `--mcp-config` still defaults to `anvil-unlocked` / keystore via `child-env.ts` and is **not** this plugin. `readonly` without `plugin_readonly` fails closed.
5. **Application `get_budget`.** Claude Code `--plugin-dir` and ChatGPT Desktop Codex (personal marketplace) both **PASS** for plugin load, MCP startup, and a single `get_budget`. See [ACCEPTANCE.md](ACCEPTANCE.md). This is not a payment acceptance test.
6. **No public marketplace.**
7. **Bundle** has no `createRequire` banner. Node ≥ 22.13 is enforced in the launcher.
8. **Codex Desktop filesystem.** Restricted threads write `Documents/Codex` by default. After isolation, MCP SQLite writes belong under `$HOME/.proofmeter/plugin-data/codex` (not `live/` or `secrets/`). **TOCTOU:** `lstat` then open is not atomic; treat Desktop sandbox as residual. If the **agent** can write the same directory, it can rewrite the journal — do not claim tamper resistance vs the agent. Trust on-chain receipts plus independent verification.
9. **`${PLUGIN_DATA}`.** Codex `mcp.json` sets `PROOFMETER_PLUGIN_SESSION_FILE` to `${PLUGIN_DATA}/session.json`. If the host leaves the literal unexpanded, the launcher falls back to `$HOME/.proofmeter/plugin-sessions/codex.json`.

## Security (packaging)

| Constraint | How |
|---|---|
| No keys/passwords in plugin | Scan test; userConfig is public address and paths only |
| No Owner signing | Unchanged MCP; plugin never ships Owner keystore |
| No session key generation | Launch requires an existing address |
| No live signing on install | Plugin JSON never sets `PROOFMETER_ENABLE_LIVE_SIGNING` |
| Uninstall does not delete journals | Defaults and live paths are under `$HOME/.proofmeter`, not `PLUGIN_ROOT` |
