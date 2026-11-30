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

1. `pnpm pack:plugins`; Codex / ChatGPT Desktop with write access to `~/.proofmeter/plugin-data/codex/` only. SQLite needs it to create `-shm` next to the WAL journal. No general write access to `~/.proofmeter`. (Historical note: this run used broader `$HOME/.proofmeter` access. That is no longer the requirement.)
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

## C. Hackathon plugin checklist (Codex, after the M2 journal migration)

**Status: PREPARED, NOT EXECUTED.** The reinstall (B1) and the session-file copy (B2) each need explicit Owner authorization. These three items are the whole plugin acceptance for the hackathon. Further hardening is listed in [KNOWN_LIMITATIONS](../docs/KNOWN_LIMITATIONS.md). Timebox: 2026-11-30 to 2026-12-01.

Fixed paths:
- Canonical journal (from M2): `~/.proofmeter/plugin-data/codex/mcp-codex.sqlite`
- Canonical session file: `~/.proofmeter/plugin-sessions/codex.json`
- Installed cache: `~/.codex/plugins/cache/proofmeter-local/proofmeter-codex/0.3.0/`
- `${PLUGIN_DATA}`: the single folder under `~/.codex/plugins/data/agent-plugins/`

### B1: approved plugin build

1. Owner: check out the approved commit with a clean worktree. Then run `codex plugin remove proofmeter-codex@proofmeter-local` and `codex plugin add proofmeter-codex@proofmeter-local`. The local marketplace reads `./plugins/codex` from that checkout.
2. Verify that each installed file's SHA-256 equals the file at the approved commit (`git show <commit>:plugins/codex/<file> | shasum -a 256`). The values at `abad927` are:

   | File | SHA-256 at `abad927` |
   |---|---|
   | `server/mcp-server.mjs` | `c2ded80a66ffa994d1f9ef161869b0e6a6e74c7c519f9fe55b6ef0f2cecf5792` |
   | `server/plugin-env.mjs` | `d5016ee9e5a831d2fe7c00c58184e830b296f8eadb5f66072338629b4c31f70d` |
   | `server/launch.mjs` | `7af40e5ede774d3775ed89e82a54c5ff6e0d62178e1f5e2b678f8f12a721079b` |
   | `mcp.json` | `f04c35324ba9e703ec4407da1b9a13f71ea46cfb645e016bf8424e2c48f1cee2` |
   | `plugin.json` | `27cb137b3faa9a1c383757300b4fc8986c97f084935950da18d40270aee5e15c` |

3. **Reject** if any hash differs, or if the cache has extra or missing files. Before the reinstall, the installed `mcp-server.mjs` is `cef3db96…`, which is stale: it predates `plugin_readonly`. Do not start Codex Desktop with a stale bundle.

### B2: session file (Owner-approved Option A)

1. Owner: `cp -p ~/.proofmeter/plugin-sessions/codex.json "${PLUGIN_DATA}/session.json"` (do this after B1, because a reinstall may recreate `${PLUGIN_DATA}`), then `chmod 600` it.
2. Verify:
   - the copy is byte-identical to the canonical file (`cmp -s`);
   - both files are regular, not symlinks, link count 1, owned by the Owner, mode `0600`;
   - `${PLUGIN_DATA}` is a real directory, not a symlink.
3. Why: `mcp.json` sets `PROOFMETER_PLUGIN_SESSION_FILE=${PLUGIN_DATA}/session.json`. Codex expands that path, and the plugin reads only that file. It does not fall back to `plugin-sessions/codex.json`.

### B3: security boundary

| Requirement | How it is checked |
|---|---|
| Live signing stays disabled | No `PROOFMETER_ENABLE_LIVE_SIGNING` anywhere. `plugin-env.mjs` strips every signing variable. |
| The ordinary plugin is `plugin_readonly` | The tool list is exactly `list_services`, `get_budget`, `get_receipts`. `pay_and_call` and `recover_payment` are absent. |
| The agent never accesses Owner key material | No read of `~/.proofmeter/secrets/`, keystores or password files. The session file holds a public address and paths only. |
| No signing, broadcast or payment | Only `get_budget` and `get_receipts` are called. No transaction is sent. |

**Pass:** B1, B2 and B3 all hold, and `get_budget` and `get_receipts` succeed in Codex Desktop. After that, **all plugin work stops** (see [ROADMAP](../docs/ROADMAP.md)). Rollback stays governed by Rule 0 in the [M2 run sheet](../docs/CODEX_MIGRATION_M2_RUN_SHEET.md), unchanged.

## Out of scope

- `pay_and_call`, `recover_payment` (except that they were not invoked)
- Live signing, keystore, Owner per-run `--mcp-config`
- Public marketplace publication
