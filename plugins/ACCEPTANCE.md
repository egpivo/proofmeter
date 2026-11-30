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

## B. ChatGPT Desktop → Codex (historical record)

This section is a **historical record**. It is **not** restricted-sandbox acceptance, and it is **not** native Codex Desktop plugin MCP handshake acceptance.

What **PASS**ed in that thread:

- In-thread spawn: `node …/plugins/codex/server/launch.mjs codex` (ordinary plugin child, `plugin_readonly`).
- Application `get_budget` on that spawn (exactly once). Runtime identity `codex`; session address matched the configured Codex session; chain ID **44005**. No other MCP tools; no signing or broadcasting.

What did **not** PASS at that recorded test:

- Native Codex Desktop plugin MCP handshake: **NOT PASS**.
- Journal-only write grant (`~/.proofmeter/plugin-data/codex/` only): **not used**. The successful spawn used **`danger-full-access`**.

Do not treat Section B as evidence that the native Desktop plugin started, or that a restricted filesystem profile was accepted. Hackathon plugin work is Section C, and still needs Owner authorization.

## C. Hackathon plugin checklist (Codex, after the M2 journal migration)

**Status: PREPARED, NOT EXECUTED.** The reinstall (B1) and the session-file copy (B2) each need explicit Owner authorization. These three items are the whole plugin acceptance for the hackathon. Further hardening is listed in [KNOWN_LIMITATIONS](../docs/KNOWN_LIMITATIONS.md). Timebox: 2026-11-30 to 2026-12-01.

Fixed paths:
- Canonical journal (from M2): `~/.proofmeter/plugin-data/codex/mcp-codex.sqlite`
- Canonical session file: `~/.proofmeter/plugin-sessions/codex.json`
- Official local cache template ([Package your plugin](https://developers.openai.com/plugins/build/plugins)): `~/.codex/plugins/cache/$MARKETPLACE_NAME/$PLUGIN_NAME/$VERSION/` with `$MARKETPLACE_NAME=proofmeter-local`, `$PLUGIN_NAME=proofmeter-codex`, and **`$VERSION=local`** for local plugins. **Do not hardcode `0.3.0`.** After the Owner installs from the Plugins Directory, **discover the actual cache directory** (`ls ~/.codex/plugins/cache/proofmeter-local/proofmeter-codex/`) and use that path. A prior install on this machine used `…/0.3.0/`; that is historical, not the verification target.
- `${PLUGIN_DATA}`: the **absolute path Codex supplies** when it expands `mcp.json` (`PROOFMETER_PLUGIN_SESSION_FILE=${PLUGIN_DATA}/session.json`). Record that value from Codex. Do not assume a folder name, and do not infer it from how many directories exist under `~/.codex/plugins/data/`.

### B1: approved plugin build

**Expected plugin file inventory** (exactly these six regular files; directories `server/` and `skills/proofmeter-usage/` exist only to hold them). This is the full repository plugin. `skills/proofmeter-usage/SKILL.md` is a legitimate bundled skill and **must not** be treated as an unexpected extra file.

| File | SHA-256 at `abad927` |
|---|---|
| `server/mcp-server.mjs` | `c2ded80a66ffa994d1f9ef161869b0e6a6e74c7c519f9fe55b6ef0f2cecf5792` |
| `server/plugin-env.mjs` | `d5016ee9e5a831d2fe7c00c58184e830b296f8eadb5f66072338629b4c31f70d` |
| `server/launch.mjs` | `7af40e5ede774d3775ed89e82a54c5ff6e0d62178e1f5e2b678f8f12a721079b` |
| `mcp.json` | `f04c35324ba9e703ec4407da1b9a13f71ea46cfb645e016bf8424e2c48f1cee2` |
| `plugin.json` | `27cb137b3faa9a1c383757300b4fc8986c97f084935950da18d40270aee5e15c` |
| `skills/proofmeter-usage/SKILL.md` | `2b888a85627bb99995afdd838cc55b9aca7ff64a4750265bf21192b32988d7c7` |

The five hashes above other than `SKILL.md` are unchanged from the previous checklist. They were re-checked against `git show abad927:plugins/codex/<file>` and match. `SKILL.md` is the same blob at `abad927` and at `dccb92a`.

**Install (Owner, after explicit authorization).** Official procedure for a repo-local marketplace plugin, from [Package your plugin](https://developers.openai.com/plugins/build/plugins) and [Plugins](https://developers.openai.com/codex/plugins):

1. Check out the approved commit with a clean worktree. The repo marketplace is `$REPO_ROOT/.agents/plugins/marketplace.json` (`name`: `proofmeter-local`, plugin `proofmeter-codex`, `source.path`: `./plugins/codex`).
2. Restart the ChatGPT desktop app.
3. Open the **Plugins Directory**, select the ProofMeter local marketplace, and install `proofmeter-codex` with the documented plus/install control. Uninstall, if needed, from that same plugin browser (**Uninstall plugin**). **Do not use unverified `codex plugin add` / `codex plugin remove` CLI commands.**
4. Discover the actual installed cache path (see template above). Codex loads that cache copy, not the marketplace tree directly.

**Verify every installed file against the approved commit** (`CACHE` = the discovered cache root):

```bash
COMMIT=abad927ba9c8939f85594022481854fa02e00b4b   # or the Owner-approved SHA if different
for f in \
  server/mcp-server.mjs \
  server/plugin-env.mjs \
  server/launch.mjs \
  mcp.json \
  plugin.json \
  skills/proofmeter-usage/SKILL.md
do
  git show "$COMMIT:plugins/codex/$f" | shasum -a 256
  shasum -a 256 "$CACHE/$f"
done
```

**Reject** if any of the six hashes differs from the table, if any of the six files is missing from `$CACHE`, or if `$CACHE` contains any **other regular file**. The bundled skill path above is required, not extra. Before a reinstall, a previous cache copy of `mcp-server.mjs` was `cef3db96…` (stale; predates `plugin_readonly`). Do not start Codex Desktop with a stale bundle.

This documentation task does **not** reinstall the plugin.

### B2: session file (Owner-approved Option A)

Do **not** run this copy as part of documentation. Do not modify the production canonical session file.

1. After B1, record the actual `${PLUGIN_DATA}` Codex supplies (see Fixed paths). A reinstall may recreate that directory.
2. Owner (when authorized): copy the canonical file to `"${PLUGIN_DATA}/session.json"`, then set the **destination** mode to `0600`. Do not require the canonical source to be `0600`.
3. Acceptance:

   **Canonical source** (`~/.proofmeter/plugin-sessions/codex.json`):
   - owner-owned
   - regular file
   - not a symlink
   - link count 1
   - not group/other-writable
   - (historical mode on this machine has been `0644`; that is allowed if the bits above hold)

   **Plugin Data destination** (`${PLUGIN_DATA}/session.json`):
   - byte-identical to the canonical source (`cmp -s`)
   - owner-owned
   - mode `0600`
   - regular file
   - not a symlink
   - link count 1

   `${PLUGIN_DATA}` itself must be a real directory, not a symlink.
4. Why: `mcp.json` sets `PROOFMETER_PLUGIN_SESSION_FILE=${PLUGIN_DATA}/session.json`. Codex expands that path, and the plugin reads only that file. It does not fall back to `plugin-sessions/codex.json`.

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
