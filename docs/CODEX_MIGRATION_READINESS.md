# Codex journal migration readiness audit

**Status:** READ-ONLY. No directories created, no journals copied, no bindings changed, no sandbox grants applied, no GitHub issues edited, no merge/push.

**Repository:** `egpivo/proofmeter`  
**Canonical main (PR #28):** `769b6d9d538e66599c35edd49ed3968965817e34`  
**Audit date:** 2026-11-28  
**Machine:** Owner Mac (`/Users/joseph`)

> **Current procedure:** [CODEX_MIGRATION_M2_RUN_SHEET.md](CODEX_MIGRATION_M2_RUN_SHEET.md) is the only executable M2 procedure. §§4–5 below are superseded and kept as history. The SQLite findings in §2 are current.

**Recommendation: `BLOCKED_ON_OWNER`**

Architecture after PR #28 already supports one session → one journal, `plugin_readonly` coexistence, and receipts `readOnly: true`. The machine is not ready: the Codex canonical journal is still under `~/.proofmeter/live/`, `plugin-data/codex/` does not exist, the plugin env will refuse the live path, the Owner Live `codex-p2.sh` / `--mcp-config` file is not on disk, and the live journal has a large uncheckpointed WAL. Those are Owner actions, not code changes.

---

## 1. Path mapping (current vs target)

| Role | Current (verified) | Target (proposed; not applied) |
|---|---|---|
| Canonical session registry | `/Users/joseph/.proofmeter/sessions/` | **unchanged** (only registry) |
| Codex binding file | `sessions/0xebe5ce4c139262cc6743cf0ed686744d9edac33f.json` | **same file**, `journal` field updated after copy |
| Bound journal today | `/Users/joseph/.proofmeter/live/mcp-codex-aevum.sqlite` | `/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite` |
| WAL / SHM today | `mcp-codex-aevum.sqlite-wal` (1 528 552 B), `-shm` (32 768 B) | `mcp-codex.sqlite-wal` / `-shm` as SQLite creates them |
| Plugin session file | `/Users/joseph/.proofmeter/plugin-sessions/codex.json` (`mcpDb` = live journal) | **same file**, `mcpDb` updated to plugin-data path |
| Plugin data dir | **absent** | `/Users/joseph/.proofmeter/plugin-data/codex/` mode `0700` |
| Plugin unused OPS leaf | n/a (plugin currently fail-closes) | `plugin-data/codex/ops-codex.sqlite` (env path only; `plugin_readonly` does not open it) |
| Plugin unused disagreement leaf | n/a | `plugin-data/codex/disagreements-codex.sqlite` (env path only) |
| Owner Live MCP_DB | documented as live journal; **runtime script missing** | **same new canonical** `plugin-data/codex/mcp-codex.sqlite` |
| Owner Live OPS_DB | `/Users/joseph/.proofmeter/live/ops-aevum.sqlite` (+ WAL 416 152 B) | **keep in `live/`** (shared telemetry; not the payment journal) |
| Owner Live disagreement ledger | `/Users/joseph/.proofmeter/live/disagreements-codex.sqlite` (+ wal/shm) | **keep in `live/`** unless Owner separately approves moving it |
| Indexer | `/Users/joseph/.proofmeter/live/indexer-aevum.sqlite` | **unchanged** |
| Archived original (after verify) | n/a | e.g. `live/archive/mcp-codex-aevum.sqlite` (+ wal/shm as they were); never delete until rollback window closes |
| Secrets | `/Users/joseph/.proofmeter/secrets/` (not read) | **unchanged; plugin must not write** |
| Live run configs | `live/run/` has evidence JSON + `velocity-watch.sh` only | Owner recreates `codex-p2.sh` / mcp-config with new `MCP_DB` |

**Which path is canonical today?**  
The binding file and `plugin-sessions/codex.json` both name **`~/.proofmeter/live/mcp-codex-aevum.sqlite`**. That is the only allowed Codex payment journal until the Owner updates the binding **once**.

**Do not** create a second `sessions/*.json` or a plugin-only journal for `0xEbE5…C33F`.

---

## 2. Verified machine facts (metadata only)

Inspected with `stat`/`ls`/`python` byte reads of WAL header. **SQLite was not opened.** No `PRAGMA`, no `sqlite3` CLI, no Node `Database` attach. Therefore WAL/SHM were not mutated by this audit.

| Item | Result |
|---|---|
| Binding `journal` | `/Users/joseph/.proofmeter/live/mcp-codex-aevum.sqlite` |
| Binding session | `0xebe5ce4c139262cc6743cf0ed686744d9edac33f` |
| `plugin-sessions/codex.json` | Same `mcpDb` and session; file mode **0644** (weaker than secrets; public paths only) |
| `plugin-data/codex/` | **Does not exist** |
| Main journal | 4096 bytes (empty-ish SQLite header page size; almost all committed state is likely still in WAL) |
| WAL | 1 528 552 bytes, magic `0x377f0682` (SQLite WAL) |
| SHM | 32 768 bytes |
| WAL vs SHM mtimes (earlier listing) | WAL ~14:20, SHM ~14:37 local — writer or leftover SHM after a process |
| `lsof` on main/wal/shm at audit time | **no holders** |
| `live/run/codex-p2.sh` | **missing** |
| `~/.codex/config.toml` | Plugin `proofmeter-codex@proofmeter-local` **enabled**; **no** `mcp_servers.proofmeter*` live-signing server (matches demo plan: live signing is per-run, not user-scope) |
| Dashboard | HTTP proxy to indexer `:8403`; **does not open MCP_DB** |
| Indexer / Provider | Use `live/ops-aevum.sqlite` and provider DBs, not the Codex MCP journal |

### Database-level questions (unresolved / leases / pending pays)

**Resolved by M0 forensic inspection (2026-11-30, `M0_PASS`).** The inspection used a cold scratch copy of main + WAL. The original was never opened by SQLite.

**Do not use `immutable=1` on this journal.**
- The journal has a 4096-byte main file and **371 WAL frames, 0 checkpointed** (91 commits). Every payment exists only in the WAL.
- Opened with `mode=ro&immutable=1`, SQLite ignores the WAL and returned **no tables at all**.
- Opened normally read-only, with the WAL present, it returned the full journal.
- So an immutable inventory would report an empty journal. A `VACUUM INTO` or `.backup` from an immutable connection would migrate an **empty** journal.

**Allowed access methods**
- A normal read-only connection (`mode=ro`, or `node:sqlite` `{ readOnly: true }`) **with the `-wal` file present**.
- Or the SQLite backup API on a normal connection, with all writers stopped.
- No checkpoint of any kind (`PASSIVE`, `FULL`, `RESTART` or `TRUNCATE`) on the original.
- A normal read-only connection may create or update `-shm`. That is a wal-index side effect, not a change to the database. For that reason, inventory should run on a scratch copy.

**Migration acceptance baseline (M0, Node v22.23.2 / SQLite 3.51.3)**
- `integrity_check`: `ok`.
- `payment_journal`: 7, all `delivered`, all session `0xebe5…c33f`.
- `payment_attempts`: 7.
- `payment_journal_transitions`: 56.
- `audits`: 7.
- `session_leases`: 0.
- Unresolved (all 9 states in `journal.ts`, including `reverted`): 0.
- Pre-sign: 0.
- The destination must match these counts **and** match row by row: requestIds, tx hashes, nonces and attempts.

**Copying rules**
- **Copying only the main SQLite file is forbidden.** It contains none of the payments.
- A cold snapshot copies **main + `-wal`** together, with writers stopped and source hashes unchanged before and after.
- **`-shm` is not needed.** SQLite rebuilds the wal-index at the destination on first open.

---

## 3. Journal consumers (dependency map)

```text
session 0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F
        │
        └── ~/.proofmeter/sessions/<addr>.json  (ONLY binding)
                    │
                    ▼
         MCP_DB = live/mcp-codex-aevum.sqlite   ← canonical today
                    │
        ┌───────────┼────────────────────────────┐
        │           │                            │
 Owner Live MCP   Ordinary Codex plugin      (future plugin-data copy)
 CAPABILITY=      plugin-env.mjs forces
 owner_live       CAPABILITY=plugin_readonly
 SIGNER=keystore  SIGNER=readonly
 pay/lease/H6     get_budget, get_receipts,
 reconcile        get_runtime_identity only
 opens AuditStore receipts: SQLite readOnly
 TelemetryStore   does NOT open OPS / ledger
 DisagreementLedger
        │
        ├── OPS_DB → live/ops-aevum.sqlite  ← also Provider + indexer
        └── disagreements-codex.sqlite      ← Owner Live only

Dashboard ──HTTP──► ops-indexer ──► live/indexer-aevum.sqlite + OPS_DB
Dashboard does not depend on MCP_DB path.
```

**Plugin fail-close today:** `plugins/shared/plugin-env.mjs` `assertPluginStorePath` requires `MCP_DB` **inside** `~/.proofmeter/plugin-data/codex/`. Current `plugin-sessions/codex.json` points at `live/`. Handshake cannot succeed until both (1) journal lives under plugin-data **and** (2) binding `journal` equals that path **and** (3) `plugin-sessions` `mcpDb` matches.

**Owner Live after migration:** must set `MCP_DB` to the **same** plugin-data sqlite. If it keeps the live path, `bindSessionDatabase` throws mismatch (fail closed — correct).

**`plugin_readonly` vs Owner Live:** `packages/mcp-server/src/main.ts` skips mkdir, skips AuditStore/Telemetry/DisagreementLedger construction, binds with `createIfMissing: false`. Tools omit `pay_and_call` / `recover_payment`. Lease/reconcile are owner_live-only. **Architecture PASS:** coexistence without `session_busy` is the design (plugin never takes `session_leases`). Residual: both must share one file; SQLite WAL allows one writer + readers; Owner Live is the writer.

---

## 4. WAL-aware migration procedure (SUPERSEDED: historical, do not run)

> **SUPERSEDED. Do not execute.** This section is the pre-M0 proposal, kept only as a historical record.
> The **only** current procedure is [CODEX_MIGRATION_M2_RUN_SHEET.md](CODEX_MIGRATION_M2_RUN_SHEET.md). Where the two conflict, the run sheet wins.
> In particular, M2 ends with **no process started**: starting Owner Live or the plugin belongs to M3, which needs separate approval.
> Rollback is allowed **only** after `parity.py` returns `CLASS=A`. Any `CLASS=B` result (new or changed rows) forbids rebinding to the old journal.


**Preconditions (Owner):**

1. Stop Owner Live Codex MCP, Codex Desktop plugin MCP, and any other process that could open the journal (`pgrep -fl mcp-server`, `lsof` on the sqlite/wal/shm).
2. Confirm `lsof` empty.
3. Optional observation, only on a scratch copy and never on the original: `PRAGMA wal_checkpoint(NOOP)` on a normal read-only connection. **Never with `immutable=1`.** Do **not** use `PASSIVE` as a probe (it can checkpoint).
4. `mkdir -p ~/.proofmeter/plugin-data/codex && chmod 700 ~/.proofmeter/plugin-data ~/.proofmeter/plugin-data/codex` — **Owner only**, not this audit.
5. Do not delete or truncate the live files.

**Copy (crash-safe, preferred order):**

1. **Preferred (rehearsed in M1):** a cold copy of **main + `-wal`** with `cp -p` into a target folder that doesn't exist yet. Do not copy `-shm`. Writers must be stopped, `lsof` must be empty, and source hashes must be identical before and after. The original is never opened and never checkpointed.
2. **Alternative:** the SQLite backup API (`.backup`, or `VACUUM INTO` into a **new** file) from a **normal**, non-immutable connection, with writers stopped. This folds the WAL into the destination, but it opens the original, which can touch `-shm`.
3. **Forbidden:**
   - copying only the 4096-byte main file;
   - any `immutable=1` connection;
   - any checkpoint on the original;
   - `mv` of the live journal;
   - overwriting an existing target;
   - "copy, then bind" with any process started in between.

**Binding update (single cutover):**

1. Verify destination opens and row counts / payment hashes match a pre-copy inventory (Owner-approved SELECT list from AuditStore schema).
2. Rewrite **one** binding JSON (`journal` → new canonical path). Keep session address identical.
3. Rewrite `plugin-sessions/codex.json` `mcpDb` to the same path. Optionally set `opsDb` to `plugin-data/codex/ops-codex.sqlite` (unused by plugin).
4. Point Owner Live `MCP_DB` at the same new path. Leave `OPS_DB` on `live/ops-aevum.sqlite`.
5. Start Owner Live **first**, confirm `get_budget`. Then start plugin.

**Archive:** After both runtimes agree, rename live `mcp-codex-aevum.sqlite*` into `live/archive/` (Owner). Do not delete.

**plugin-data ops/disagreements files:** create empty parent dir only. Do **not** copy `ops-aevum` or `disagreements-codex` into plugin-data as a second payment journal. Plugin never initializes them.

---

## 5. Rollback (SUPERSEDED: historical, do not run)

> **SUPERSEDED. Do not execute.** This section is the pre-M0 proposal, kept only as a historical record.
> The **only** current procedure is [CODEX_MIGRATION_M2_RUN_SHEET.md](CODEX_MIGRATION_M2_RUN_SHEET.md). Where the two conflict, the run sheet wins.
> In particular, M2 ends with **no process started**: starting Owner Live or the plugin belongs to M3, which needs separate approval.
> Rollback is allowed **only** after `parity.py` returns `CLASS=A`. Any `CLASS=B` result (new or changed rows) forbids rebinding to the old journal.


1. Stop both MCP processes.
2. Restore binding `journal` to `/Users/joseph/.proofmeter/live/mcp-codex-aevum.sqlite` (or `live/archive/…` if renamed; move archive back first).
3. Restore `plugin-sessions/codex.json` `mcpDb`.
4. Restore Owner Live `MCP_DB`.
5. Leave `plugin-data/codex/mcp-codex.sqlite*` in place as a discarded copy until Owner deletes it; do not automatically delete.
6. If cutover wrote new rows only on the destination, rolling back **loses** those rows unless they are copied back with the same WAL-aware backup. Prefer rollback **before** any Owner Live payment on the new file.

---



## 6. Restricted sandbox acceptance checklist

Do **not** use `danger-full-access`.

| Layer | Writable | Read-only | Verify |
|---|---|---|---|
| 1. Agent FS (Codex Desktop profile) | `~/.proofmeter/plugin-data/codex/` | `sessions/`, `plugin-sessions/`, `live/`, `secrets/` | Agent `open`/`write` denied outside plugin-data |
| 2. Native MCP process FS | Same write grant so SQLite can create `-shm` under plugin-data | Must not write `live/` or `secrets/` | `fs_usage` on MCP pid |
| 3. Application capability | N/A (not a sandbox) | `PROOFMETER_CAPABILITY=plugin_readonly`, `SIGNER=readonly`, no pay tools | Handshake + tool list |

**`fs_usage` (Owner, after migration):**

```zsh
# pid = native Codex MCP node (mcp-server/dist/main.js), not the agent
sudo fs_usage -w -f filesys -t 30 $MCP_PID | tee /tmp/proofmeter-codex-fs_usage.txt
# In Codex Desktop: get_budget, get_receipts only. Do not pay_and_call / recover_payment / revoke.
```

Pass if wrds/writes appear only under `plugin-data/codex/` (including `-shm`). Fail if any write under `live/` or `secrets/`. Agent writes to `plugin-data/codex/` are **in scope for the agent** and are **not** tamper resistance.

**Residual risk (do not claim otherwise):** if the agent may write `plugin-data/codex/`, it can modify the journal bytes. Integrity vs the agent is out of scope. Owner Live remains the payment writer.

**Acceptance after approved migration:**

- Native MCP handshake succeeds  
- `get_budget` / `get_receipts` succeed  
- Runtime identity `codex`; session `0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F`; chain 44005  
- No journal create/migrate in plugin startup; no lease; no reconcile; no sign/broadcast  
- No writes under `live/` or `secrets/`  
- Owner Live uses the same journal; concurrent plugin does not `session_busy`  
- **Do not** call `pay_and_call`, `recover_payment`, revoke, or any Owner transaction during plugin acceptance  

---

## 7. Owner actions requiring separate approval

1. `mkdir` / `chmod 0700` `~/.proofmeter/plugin-data/codex/`  
2. Stop live Codex MCP (and plugin if running)  
3. Read-only SQLite inventory on a cold scratch copy (main + WAL, normal read-only connection, **never `immutable=1`**). Done in M0 (`M0_PASS`); repeat the hash check at cutover.  
4. WAL-aware backup into `plugin-data/codex/mcp-codex.sqlite`  
5. Rewrite **one** session binding JSON  
6. Rewrite `plugin-sessions/codex.json`  
7. Recreate Owner Live launch (`codex-p2.sh` or `$HOME/.proofmeter/live/run/` mcp-config) with new `MCP_DB`; do not put live signing in `~/.codex/config.toml`  
8. Codex Desktop restricted write grant **only** for `plugin-data/codex/`  
9. `fs_usage` capture during plugin acceptance  
10. Archive (not delete) old `live/mcp-codex-aevum.sqlite*`  
11. Optional: chmod `plugin-sessions/codex.json` to `0600`  
12. **Not authorized here:** GitHub issues #10/#13, Solidity, payment logic, merge/push, live pay, recover, revoke  

Documented Owner Live Codex launch (from `docs/AEVUM_FULL_DEMO_PLAN.md` §5.2) still uses `MCP_DB=$HOME/.proofmeter/live/mcp-codex-aevum.sqlite` via per-invocation `codex -c mcp_servers.proofmeter-codex.env=…`. That env must change in lockstep with the binding.

---

## 8. Prerequisite assessment

| ID | Prerequisite | Result |
|---|---|---|
| P1 | PR #28 on main `769b6d9` | **PASS** (inspected) |
| P2 | One session → one binding file | **PASS** (architecture + current disk) |
| P3 | Plugin `plugin_readonly` + `readonly` signer; no pay tools; no journal init | **PASS** (source) |
| P4 | Receipts `{ readOnly: true }`; SHM may change | **PASS** (source); SHM not a journal write |
| P5 | Owner Live retain pay/lease/reconcile/H6 | **PASS** (source; `owner_live` unchanged) |
| P6 | Plugin and Owner share same journal path | **PASS** design / **FAIL** current config (plugin-data vs live) |
| P7 | Target `plugin-data/codex/` exists mode 0700 | **FAIL** (absent) |
| P8 | Binding already points at target | **FAIL** (points at live) |
| P9 | `plugin-sessions/codex.json` matches target | **FAIL** (points at live) |
| P10 | Owner Live mcp-config / `codex-p2.sh` located and MCP_DB known | **FAIL** (script missing; config.toml has plugin enable only) |
| P11 | WAL folded or copy-with-WAL plan required | **FAIL** if copy-main-only; procedure above required |
| P12 | No active holders at cutover | **INCONCLUSIVE** long-term (empty `lsof` at audit; SHM recently touched) |
| P13 | Unresolved payments / leases / pending attempts | **INCONCLUSIVE** (no SQLite attach) |
| P14 | Dashboard independent of old MCP_DB | **PASS** (indexer HTTP only) |
| P15 | Restricted sandbox without danger-full-access | **INCONCLUSIVE** (not tested; grant not applied) |
| P16 | Concurrent plugin + Owner Live without `session_busy` | **PASS** design / **INCONCLUSIVE** until both run on one file |
| P17 | Agent cannot be claimed tamper-resistant if it can write plugin-data | **PASS** (risk recorded) |

---

## 9. Recommendation

**`BLOCKED_ON_OWNER`**

Not `READY_FOR_MIGRATION`: target directory, binding, plugin-sessions, and Owner Live launch file are not in the target state; WAL is large; payment/lease inventory was not read.

Not `BLOCKED_ON_ARCHITECTURE`: PR #28 already encodes the capability split, single registry, plugin fail-closed bind, and receipts read-only open. Do not add a second Codex session binding.

Implement nothing until the Owner reviews this report and explicitly approves the actions in §7.
