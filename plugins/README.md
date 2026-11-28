# ProofMeter local plugins

Locally installable Claude Code and Codex Desktop plugins around the **existing** stdio MCP server (`packages/mcp-server`). There is no new MCP implementation, no remote MCP, no Security Skill, and no public marketplace publication.

## Layout

```text
plugins/
  shared/launch.mjs                         # runtime pin + fail-closed env (not a second server)
  shared/skills/proofmeter-usage/SKILL.md   # canonical usage guide
  claude-code/
    .claude-plugin/plugin.json
    .mcp.json
    skills/proofmeter-usage/SKILL.md
    server/                                 # generated: launch.mjs + mcp-server.mjs
  codex/
    plugin.json
    mcp.json
    skills/proofmeter-usage/SKILL.md
    server/                                 # generated (same bundle, runtime=codex)
  pack.mjs
  COMPATIBILITY.md
```

## Build the bundle

The TypeScript MCP server depends on workspace package `@proofmeter/shared`. Packaging esbuild-bundles `packages/mcp-server/src/main.ts` so `node` can start it without the monorepo `node_modules` graph.

```bash
pnpm build
pnpm pack:plugins
```

`server/` is generated and gitignored. Uninstalling or deleting the plugin directory does **not** delete `~/.proofmeter/` journals, ledgers, or `~/.proofmeter/sessions/*.json` bindings.

## Installation (does not write user-level MCP config)

### Prerequisites (Owner, outside the plugin)

1. Create **separate** PolicyVault sessions for Claude and Codex. The plugin does not call `createSession` and does not generate keys.
2. Set the **public** session address for that runtime. Claude Code `--plugin-dir` does not apply `--settings pluginConfigs` (observed: MCP refuses `${user_config.*}` until `/plugin manage`). Use `$HOME/.proofmeter/plugin-sessions/claude.json` (`sessionAddress`, optional `mcpDb`).
3. Owner-precreate `$HOME/.proofmeter/plugin-data/claude` and `$HOME/.proofmeter/plugin-data/codex` with mode `0700` (process uid). The plugin **does not** mkdir `~/.proofmeter`. Plugin SQLite files (`mcp-`/`ops-`/`disagreements-<runtime>.sqlite`) must stay inside that directory.
4. **One session → one journal.** The only session registry is `$HOME/.proofmeter/sessions`. The plugin **reads** that binding and refuses to start if `MCP_DB` is not the bound journal. It never creates a second binding under `plugin-data`. Until Owner migrates the live Codex journal into `plugin-data/codex` **and** updates that single binding, the ordinary plugin **fail-closes**.
5. Plugin launch **strips** inherited live-signing/keystore env and sets `PROOFMETER_SIGNER=readonly`. `pay_and_call` is refused at preflight (**no Provider quote**, no journal insert). Live payments remain Owner per-run `--mcp-config`. Shared live OPS/indexer files are unchanged.
6. Node ≥ 22.13. Symlinks (including parent directories), WAL/SHM/journal sidecars that are symlinks or hardlinks, and path traversal are refused. `lstat` then open is TOCTOU; Desktop sandbox is residual. The agent can still rewrite a journal it can write — journals are **not** tamper-resistant vs the agent.


### Claude Code (session-scoped, no `claude mcp add`)

From the repository after `pnpm pack:plugins`:

```bash
claude --plugin-dir "$PWD/plugins/claude-code"
```

Enable the plugin if prompted. Write the Claude session public address to `$HOME/.proofmeter/plugin-sessions/claude.json`. Do not point `mcpDb` at `~/.proofmeter/live/` unless that path is already the **single** canonical binding **and** an Owner-approved migration has placed the journal under `plugin-data/claude`.

Confirm `get_budget` on `proofmeter-claude` only. Do not use a cloud session.

Validate (Claude Code 2.1.153+):

```bash
claude plugin validate "$PWD/plugins/claude-code" --strict
```

### Codex Desktop (desktop-only stdio)

Official portable format: root `plugin.json` + `mcp.json` with `"type": "stdio"` and `${PLUGIN_ROOT}`. `extensions.com.openai.requires_local_executor` is `true`.

Repo catalog (local, not the public Plugin Directory): `.agents/plugins/marketplace.json` points at `./plugins/codex` with `installation: AVAILABLE`.

1. `pnpm pack:plugins`
2. Restart Codex / ChatGPT Desktop.
3. Install **proofmeter-codex** from the local repo marketplace (do not publish).
4. Session address (public only, no secrets), in order:
   - `PROOFMETER_SESSION_ADDRESS` if the Desktop process actually forwards it (not in Codex's default stdio env allowlist);
   - otherwise a JSON file at `${PLUGIN_DATA}/session.json` (`{"runtime":"codex","sessionAddress":"0x…"}`) if the host expands `${PLUGIN_DATA}` in `mcp.json` `env`;
   - otherwise `$HOME/.proofmeter/plugin-sessions/codex.json` (outside the plugin cache).
5. Call **only** `get_budget` on `proofmeter-codex`. Confirm the session is the Mac host, not Codex Cloud. The plugin will not start against the current live journal until Owner migrates the canonical binding.

Do **not** add a user-level `~/.codex/config.toml` MCP server to work around Desktop env. Do **not** use an undocumented `.codex-plugin/.mcp.json` `env_vars` overlay unless it is separately proven on this Desktop version.

Codex CLI TUI sessions are **not** this plugin's control path (vendor limitation). Do not add a CLI bridge.

The Agent Plugins `mcp.json` schema allows `env` string literals only (no `env_vars` field). Session address therefore comes from the **host environment**, not from the package.

## Capability boundary (ordinary plugin vs Owner per-run MCP)

The **ordinary installed plugin** always sets `PROOFMETER_SIGNER=readonly` after stripping live-signing and keystore environment variables.

| Path | What works |
|---|---|
| Claude Code / Codex Desktop plugin (`server/launch.mjs`) | `get_budget` (and other read tools). **No** signing or broadcasting on any chain, including Anvil 31337 and Aevum 44005. |
| Owner-approved per-run MCP (`packages/mcp-server` via `--mcp-config`, not this launcher) | Live or local-demo payments, only with the existing signer, vault, budget, and (on Aevum) `PROOFMETER_ENABLE_LIVE_SIGNING=44005` plus keystore paths the Owner supplies outside this package. |

Installation grants **no** spending authority. Do not treat the plugin, skill, or marketplace install as payment-capable. The MCP process still *lists* `pay_and_call`; the ordinary plugin refuses it in preflight before quoting.

## Tests

```bash
pnpm pack:plugins
pnpm test:plugins
```
