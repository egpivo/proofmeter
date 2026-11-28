# Plugin application acceptance

This record is **read-only application acceptance** (`get_budget` only). It is **not** a payment acceptance test. No `pay_and_call`, revoke, live signing, or secrets were used.

Pack: `pnpm pack:plugins`. Bundles: `plugins/claude-code/server/mcp-server.mjs` and `plugins/codex/server/mcp-server.mjs`.

Ordinary installed plugins force `PROOFMETER_SIGNER=readonly`. `get_budget` is in scope; payment signing and broadcasting through this path are not.

## A. Claude Code `--plugin-dir`

Procedure (executed):

1. Shell without live-signing or keystore env for the plugin child.
2. `claude --plugin-dir "$PWD/plugins/claude-code"` from the repository (local session, not cloud).
3. Plugin enabled. Session public address via `$HOME/.proofmeter/plugin-sessions/claude.json`.
4. Journal bound outside the plugin tree (`$HOME/.proofmeter/…`).
5. MCP child: `node …/plugins/claude-code/server/launch.mjs claude`.
6. **`get_budget` only.**

| Check | Result |
|---|---|
| Application-level plugin loading | **PASS** |
| MCP startup | **PASS** |
| `get_budget` | **PASS** |

## B. ChatGPT Desktop → Codex (personal marketplace)

Procedure (executed):

1. `pnpm pack:plugins`; Codex / ChatGPT Desktop with write access to `$HOME/.proofmeter` (restricted Desktop sandbox otherwise cannot open WAL journals there).
2. Install `proofmeter-codex` from the **repo** marketplace (`.agents/plugins/marketplace.json` only). No user-level `[mcp_servers]` in `~/.codex/config.toml`.
3. Session file: Desktop `${PLUGIN_DATA}/session.json` and/or `$HOME/.proofmeter/plugin-sessions/codex.json` (public address only).
4. Mac host, not Codex Cloud.
5. **`get_budget` only**, exactly once.

| Check | Result |
|---|---|
| Personal marketplace installation | **PASS** |
| MCP startup | **PASS** |
| Runtime identity | **codex** |
| Session address | **PASS** (matches the configured Codex session) |
| `get_budget` | **PASS**, exactly once |
| Chain ID | **44005** |
| Other MCP tools | none called |
| Signing or broadcasting | none |

## Out of scope

- `pay_and_call`, `recover_payment` (except that they were not invoked)
- Live signing, keystore, Owner per-run `--mcp-config`
- Public marketplace publication
