# ProofMeter local plugins

Locally installable Claude Code and Codex Desktop plugins around the existing stdio MCP server in packages/mcp-server. The MVP capability boundary is asymmetric:

- **Codex Desktop Plugin:** payment-capable through plugin_session, using only the dedicated Codex session key and the existing on-chain session limits.
- **Claude Code Plugin:** read-only.
- **Claude payments:** use the existing verified Owner-approved per-run MCP configuration, not the Claude Plugin.

The Owner key is never used by either plugin and must remain off the agent machine.

## Layout

~~~text
plugins/
  shared/launch.mjs
  shared/plugin-env.mjs
  shared/skills/proofmeter-usage/SKILL.md
  claude-code/
    .claude-plugin/plugin.json
    .mcp.json
    server/                       # generated bundle
  codex/
    plugin.json
    mcp.json
    skills/proofmeter-usage/SKILL.md
    server/                       # generated bundle
  pack.mjs
~~~

## Build

~~~bash
pnpm build
pnpm pack:plugins
~~~

The TypeScript MCP server is bundled for local stdio launch. Generated server/ directories are not source files.

## Shared prerequisites

1. Node 22.13 or later.
2. Owner-precreated ~/.proofmeter/plugin-data/claude and ~/.proofmeter/plugin-data/codex directories, mode 0700.
3. The canonical ~/.proofmeter/sessions registry and the session-to-journal binding (for a new Codex session: `plugins/shared/bootstrap-session.mjs`, below).
4. Do not create a second journal or session binding. The plugin does not migrate journals and does not create the canonical binding.
5. Plugin SQLite paths remain inside ~/.proofmeter/plugin-data/<runtime>/. The plugin never creates the parent directories.

## Claude Code Plugin — read-only

From the repository after packing:

~~~bash
claude --plugin-dir "$PWD/plugins/claude-code"
~~~

Use the public Claude session address and the existing canonical journal binding. The Claude Plugin forces plugin_readonly / readonly. It exposes list_services, get_budget and get_receipts only. Claude live payments continue through the existing verified per-run MCP configuration.

## Codex Desktop Plugin — payment-capable

The Codex plugin manifest uses a relative launch entry:

~~~json
{
  "mcpServers": {
    "proofmeter-codex": {
      "type": "stdio",
      "command": "node",
      "args": ["server/launch.mjs", "codex"],
      "cwd": "./",
      "env": {
        "PROOFMETER_PLUGIN_SESSION_FILE": "${PLUGIN_DATA}/session.json",
        "PROOFMETER_PLUGIN_PAYMENT": "1"
      }
    }
  }
}
~~~

Codex must expand both PLUGIN_ROOT and PLUGIN_DATA. The session file is read from the exact expanded ${PLUGIN_DATA}/session.json path. In payment mode there is no fallback to ~/.proofmeter/plugin-sessions/codex.json; if the placeholder is unresolved or the file is missing, startup fails closed.

The Plugin Data file is the session descriptor downloaded from the Dashboard (`GET /api/codex-descriptor`). It contains public addresses only:

~~~json
{
  "schema": "proofmeter.codex-session/v2",
  "sessionAddress": "0x…",
  "vaultAddress": "0x…",
  "ownerAddress": "0x…",
  "chainId": 44005,
  "note": "…"
}
~~~

`vaultAddress` and `ownerAddress` come only from this file (the plugin strips them from the outside environment). The MCP server refuses to start unless the vault's on-chain `owner()` is `ownerAddress`, and H2 re-verifies the vault before every signature. The single-vault M2 form `{"runtime":"codex","sessionAddress":"0x…"}` is still accepted for the legacy demo vault.

The plugin uses the journal at ~/.proofmeter/plugin-data/codex/mcp-codex.sqlite and the session's binding in ~/.proofmeter/sessions. It never creates either itself.

### New session: one-time bootstrap (Owner-run)

For a new session key (a new reviewer, or a new session for an existing vault), create the local state once from the repository:

~~~sh
node plugins/shared/bootstrap-session.mjs --descriptor ~/Downloads/session.json --install "<Codex PLUGIN_DATA>/session.json"
~~~

It validates the descriptor exactly as the plugin does, creates ~/.proofmeter, plugin-data/codex and sessions (0700), an empty journal (0600, O_EXCL) and the session binding (O_EXCL). It never overwrites an existing journal, binding or descriptor, never copies another reviewer's journal, and only checks that `~/.foundry/keystores/pm-codex` and `~/.proofmeter/secrets/pm-codex.password` exist; it never reads them. Use `--dry-run` to see the actions first.

### Codex session signer

The plugin environment discards inherited signing configuration and sets only the dedicated Codex session signer:

- ~/.foundry/keystores/pm-codex
- ~/.proofmeter/secrets/pm-codex.password
- PROOFMETER_SIGNER=keystore
- PROOFMETER_CAPABILITY=plugin_session
- PROOFMETER_ENABLE_LIVE_SIGNING=44005
- signer-side maximum payment: 10,000 raw tUSD8

Both session signer files must exist and be mode 0600. The signer refuses the Owner and faucet addresses, checks the configured session address, and signs only tier-0 PolicyVault.pay on the pinned Aevum vault. The Owner key and password are not read, configured or stored by the plugin.

The agent machine still contains a Codex **session** keystore. A same-OS-user process may be able to read files accessible to that user; the session signer is not an OS sandbox. Keep the Owner key on the separate Owner device.

### Fallback A

If no permitted cwd spelling launches in the installed Codex Desktop by end of 2026-12-01, use fallback A on 2026-12-02. Stop plugin launch attempts. Codex payments then use the existing verified per-run MCP configuration; the Codex Plugin is disabled. The Owner transaction plan is unchanged.

## Capability table

| Runtime path | Capability |
|---|---|
| Codex Desktop Plugin | plugin_session; payment and recovery tools available |
| Claude Code Plugin | plugin_readonly; read-only tools only |
| Claude per-run MCP | owner_live; existing verified payment route |
| Codex per-run MCP (fallback A) | owner_live; existing verified payment route |

## Filesystem and SQLite

- The Codex payment plugin uses the session's journal and binding (created once by `bootstrap-session.mjs` for a new session); it does not create or migrate either.
- Plugin data directories must already exist and be mode 0700.
- MCP_DB, OPS_DB and the disagreement ledger stay inside the runtime's plugin-data directory.
- SQLite WAL/SHM sidecars may require directory write permission. Do not describe the plugin as a fully read-only process.
- The signer does not expose key material through MCP, but the same-user process boundary remains a limitation.

## Tests

~~~bash
pnpm pack:plugins
pnpm test:plugins
~~~

The live Codex Desktop checkpoint is separate from unit tests: test the relative server/launch.mjs entry with cwd spellings ., ./ and ${PLUGIN_ROOT}, stopping after the first successful launch. No more than those three attempts are permitted.
