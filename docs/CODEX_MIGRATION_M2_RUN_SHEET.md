# Codex journal migration: M2 run sheet

**Status: PREPARED, NOT APPROVED.** This document does not authorize M2. Running it needs the Owner's separate written approval (step 0).

## Sources

| Document | Role |
|---|---|
| M1 closeout review (`~/proofmeter-audit/codex-migration/m1/M1_CLOSEOUT_REVIEW.md`) | **Authoritative** for prerequisites (§4) and rollback rules (§5) |
| M0 forensic inventory (`…/m0/CODEX_JOURNAL_FORENSIC_M0.md`) | Baseline facts. Its `inv-normal.json` held only a subset of columns, so it is **superseded for parity** by `m2-prep/baseline-full.json`. |
| M1 rehearsal (`…/m1/CODEX_MIGRATION_M1_REHEARSAL.md`, `rehearse-out.json`) | Rehearsed procedure |
| [CODEX_MIGRATION_READINESS.md](CODEX_MIGRATION_READINESS.md) | Context. WAL rules corrected after M0. |
| Code | `main` `769b6d9`: `packages/mcp-server/src/{main,session-binding,capability,audit-store}.ts`, `plugins/shared/plugin-env.mjs` |

**Helper scripts** (in `~/proofmeter-audit/codex-migration/m2-prep/`, mode 0600):
- `inv-m2.mjs`: a **full** read-only inventory. It covers the schema with its SQL, and **every column of every row of every table** (`payment_journal`, `payment_attempts`, `payment_journal_transitions`, `audits`, `session_leases`, `sqlite_sequence`) in a deterministic order (`ORDER BY` every column). It also computes the derived consistency checks.
- `parity.py`: compares **every key** of a candidate inventory with the baseline, including schema and full tables. It prints a classification and exits with `0` = `CLASS=A` (`PARITY_PASS`), `1` = `CLASS=B` or `2` = `CLASS=INCIDENT`. **It fails closed:**
  - `1` is returned **only** when both inventories were read, parsed and structurally validated, and a logical difference was found (any column, schema, lease, unresolved or pre-sign row).
  - **Everything else is `2`**: missing arguments, an unreadable, empty or malformed file, missing inventory keys or tables, integrity not `ok`, or any unexpected error.
  - All exit paths were tested: same → 0, changed row → 1; missing file, empty, malformed JSON, wrong structure, no arguments and bad integrity → 2.
- `baseline-full.json`: the pinned full baseline. It was built with `inv-m2.mjs` from a cold copy of the source whose main and WAL hashes equal M0 (`f1c1d714…`, `aa60cb7c…`).
- **Sensitivity was tested on scratch copies.** Changing any single one of these was classified `CLASS=B`: journal `reason`, attempt `receipt_block_hash`, transition `note`, audit `audit_json`, or inserting a lease row. An unchanged copy gives `CLASS=A`.
- The SHA-256 of all three files is pinned in Appendix A, and step 1 checks it, failing closed.

## Fixed values

```bash
SES=0xebe5ce4c139262cc6743cf0ed686744d9edac33f
L=/Users/joseph/.proofmeter/live
SRC=$L/mcp-codex-aevum.sqlite                        # old journal O (never written, never opened by SQLite)
DST_DIR=/Users/joseph/.proofmeter/plugin-data/codex
DST=$DST_DIR/mcp-codex.sqlite                        # new journal N
BIND=/Users/joseph/.proofmeter/sessions/$SES.json
PSESS=/Users/joseph/.proofmeter/plugin-sessions/codex.json
AUD=/Users/joseph/proofmeter-audit/codex-migration
M2=$AUD/m2
```

**M0 baseline hashes.** The source must still have these exact values.
```
f1c1d714b195aa1795c50ed2db1795613d868a07340cbf0b1a563384fdfebdcf  mcp-codex-aevum.sqlite
aa60cb7cadd310d3860845962c70a0aa4c1a8a4e35b0f00f78fcc40644dfa78c  mcp-codex-aevum.sqlite-wal
efd842898fb681c6f16fbce70bbc89c2615905f88abf9fd65886df4e5278f6ce  mcp-codex-aevum.sqlite-shm
```

**M0 logical baseline:**
- `integrity_check` ok.
- `payment_journal` 7 (all `delivered`), `payment_attempts` 7, `payment_journal_transitions` 56, `audits` 7, `session_leases` 0.
- 0 unresolved (all 9 `UNRESOLVED_STATES`, including `reverted`). 0 pre-sign.

**SQLite copy validation rules.** Two separate checks; neither replaces the other.

| Check | Applies to | Rule |
|---|---|---|
| Source immutability | `$SRC` main, WAL, SHM | SHA-256 equals M0 before the copy (step 3), after the copy (step 6) and after cutover (step 11). The source SHM is hashed only to prove nothing opened the source. |
| Copy fidelity | `$DST` main, WAL | Byte-identical to the source main and WAL (step 6). **Main + WAL are both required.** The main file is a 4096-byte header with no tables; all payments are in the WAL. |
| SHM | destination | **Not copied, and optional.** SQLite rebuilds it on first open. It is never hashed or compared. |
| Logical validity | `$DST`, via a scratch copy | `integrity_check` = `ok` **and** `parity.py` = `PARITY_PASS` (exit 0) against `baseline-full.json` (step 7, again at step 11). **Both are mandatory even when the hashes match.** Matching hashes don't prove SQLite can read the WAL, and after any open the destination WAL may legitimately change. |

**Owner Live database configuration after cutover.** All three must be set explicitly, plus the capability:
```bash
MCP_DB=/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite
OPS_DB=/Users/joseph/.proofmeter/live/ops-aevum.sqlite
PROOFMETER_DISAGREEMENT_DB=/Users/joseph/.proofmeter/live/disagreements-codex.sqlite
PROOFMETER_CAPABILITY=owner_live
```

Why `PROOFMETER_DISAGREEMENT_DB` must be explicit:
- `main.ts` defaults the ledger to `dirname(MCP_DB)/disagreements-codex.sqlite`.
- The ledger used so far is `live/disagreements-codex.sqlite`. Evidence: the demo's `MCP_DB` was under `live/`, and that file exists (WAL 86,552 bytes).
- Without the override, Owner Live would silently start a second, empty ledger.

## Responsibilities

| Actor | May do |
|---|---|
| **Agent** (read-only) | `pgrep`, `lsof`, `stat`, `shasum`, `realpath`, `cat` of public JSON (binding, plugin session file), `git` reads, inventory and parity on **scratch copies** or on the destination opened read-only. Writes only under `$AUD` (outside `~/.proofmeter`). |
| **Owner: file operations** | Closing Codex Desktop and stopping processes; `mkdir`/`chmod` of `plugin-data`; the `cp` of main + WAL; backing up and rewriting the binding and the plugin session file. |
| **Owner: configuration** | The Owner Live launch file/command (§fixed values); the Codex Desktop sandbox grant (that belongs to M3, not M2). |
| **Outside M2 entirely** | Any chain transaction, `pay_and_call`, `recover_payment`, revoke, Owner transaction, keystore or password access, Owner Live start, Codex Desktop start, deleting or moving the old journal. |

## Forbidden throughout

- `immutable=1`.
- Any `wal_checkpoint`, including NOOP, on the source **or** the destination.
- Copying the main file without its WAL.
- `mv` or editing the source.
- Overwriting an existing destination.
- Starting any ProofMeter process between step 3 and step 10.
- A second binding file, or a second registry.

## Procedure

Every step must produce the evidence named for it, saved under `$M2/`. **Any abort condition stops the run.** Nothing is ever deleted.

### Step 0: approval (Owner)
- Written approval that names this document's commit hash.
- **Abort if** there is no approval.

### Step 1: preflight, read-only (Agent)
```bash
mkdir -m 700 $M2   # outside ~/.proofmeter
git -C <REPO> rev-parse HEAD                      > $M2/01-repo-head.txt
ls -la /Users/joseph/.proofmeter                   > $M2/01-proofmeter-ls.txt
test ! -e /Users/joseph/.proofmeter/plugin-data && echo ABSENT > $M2/01-plugin-data.txt
cat $BIND $PSESS                                   > $M2/01-configs.txt
shasum -a 256 ~/.codex/config.toml                 > $M2/01-codex-config.sha
cat > $M2/01-tooling.expected <<EOF
33975aaa79a2b6eeb4511b50ee8513a63d1fd87efa79bde39da92d4c9e010521  $AUD/m2-prep/inv-m2.mjs
79a1621bdbbe3732ff828d5fcdfa8d2eaad7854d99a03d26eb501eb84e0eb9b6  $AUD/m2-prep/parity.py
66d62070d035979031bea7c1f8dbcbdc122a8cc13e03750a89ca862cae286b9f  $AUD/m2-prep/baseline-full.json
EOF
shasum -a 256 -c $M2/01-tooling.expected > $M2/01-tooling.check || { echo "ABORT: tooling hash mismatch"; exit 1; }
```
- Expected: the binding's `journal` equals `$SRC`, and `plugin-sessions` `mcpDb` equals `$SRC`.
- **Abort if** `plugin-data` exists, the binding points anywhere else, or `shasum -c` reports any mismatch. (It fails closed: a non-zero exit stops the run.)

**Path safety before anything is created** (Agent). The intended destination and every ancestor that already exists must be real directories, not symlinks, and owned by the Owner:
```bash
for p in /Users /Users/joseph /Users/joseph/.proofmeter /Users/joseph/.proofmeter/sessions /Users/joseph/.proofmeter/plugin-sessions; do
  test -L "$p" && { echo "ABORT: symlink $p"; exit 1; }
  test -d "$p" || { echo "ABORT: not a directory $p"; exit 1; }
done
test "$(realpath /Users/joseph/.proofmeter)" = /Users/joseph/.proofmeter || { echo "ABORT: realpath"; exit 1; }
test ! -e /Users/joseph/.proofmeter/plugin-data && test ! -L /Users/joseph/.proofmeter/plugin-data || { echo "ABORT: plugin-data exists"; exit 1; }
stat -f '%N %Su %Sp' /Users/joseph/.proofmeter > $M2/01-paths.txt
```

### Step 2: freeze (Owner), then verify (Agent)
1. Owner: quit Codex Desktop (including any Codex app-server it owns), any Codex CLI with a `proofmeter-codex` server, and any Owner Live session. Do not open a terminal that runs a launch script.
2. Agent:
   ```bash
   pgrep -fl 'mcp-server/dist/main.js|server/launch.mjs|mcp-server.mjs' > $M2/02-pgrep-before.txt; echo rc=$?
   lsof $SRC $SRC-wal $SRC-shm > $M2/02-lsof-before.txt; echo rc=$?
   ```
   - Expected: `pgrep` rc=1, `lsof` rc=1, both files empty.
- **Abort if** any process is found or any file holder exists.

### Step 3: source hashes, before (Agent)
```bash
shasum -a 256 $SRC $SRC-wal $SRC-shm | sort -k2 > $M2/03-src-before.sha
stat -f '%N|%z|%Sm|%Sp' $SRC $SRC-wal $SRC-shm > $M2/03-src-meta.txt
{ test -e $SRC-journal && echo "journal PRESENT" || echo "journal ABSENT"; } >> $M2/03-src-meta.txt
```
- **Abort if** any hash differs from the M0 baseline, or a `-journal` file exists. In that case, repeat M0 before going further.

### Step 4: create the destination folder (Owner)
```bash
mkdir -m 700 /Users/joseph/.proofmeter/plugin-data      # must not exist yet
mkdir -m 700 $DST_DIR
```
Agent then checks:
**Immediately after `mkdir`, before step 5 copies anything** (Agent). Each check uses `lstat` semantics (`test -L`, `stat` without `-L`) and the realpath. Any failure stops the run:
```bash
for p in /Users/joseph/.proofmeter /Users/joseph/.proofmeter/plugin-data $DST_DIR; do
  test -L "$p" && { echo "ABORT: symlink $p"; exit 1; }
  test -d "$p" || { echo "ABORT: not a directory $p"; exit 1; }
  test "$(stat -f '%Su' "$p")" = "$(id -un)" || { echo "ABORT: owner $p"; exit 1; }
done
for p in /Users/joseph/.proofmeter/plugin-data $DST_DIR; do
  test "$(stat -f '%Lp' "$p")" = 700 || { echo "ABORT: mode $p"; exit 1; }
done
test "$(realpath $DST_DIR)" = /Users/joseph/.proofmeter/plugin-data/codex || { echo "ABORT: realpath"; exit 1; }
test -z "$(ls -A $DST_DIR)" || { echo "ABORT: destination not empty"; exit 1; }
stat -f '%N %Sp %Su' /Users/joseph/.proofmeter/plugin-data $DST_DIR > $M2/04-dst-dir.txt; echo PATHS_OK >> $M2/04-dst-dir.txt
```
- Step 5 may start **only** when `04-dst-dir.txt` ends with `PATHS_OK`.
- **Abort if** either folder already existed, or any check above fails.

### Step 5: cold WAL-aware copy (Owner)
```bash
cp -p $SRC     $DST          # main
cp -p $SRC-wal $DST-wal      # WAL. Required: all 7 payments live only in the WAL.
# do NOT copy -shm: SQLite rebuilds the wal-index on first open
```

### Step 6: source hashes after, and copy integrity (Agent)
```bash
lsof $SRC $SRC-wal $SRC-shm > $M2/06-lsof-after.txt; echo rc=$?          # rc=1
pgrep -fl 'mcp-server/dist/main.js|server/launch.mjs|mcp-server.mjs' > $M2/06-pgrep-after.txt; echo rc=$?
shasum -a 256 $SRC $SRC-wal $SRC-shm | sort -k2 > $M2/06-src-after.sha
diff $M2/03-src-before.sha $M2/06-src-after.sha && echo SRC_UNCHANGED
shasum -a 256 $DST $DST-wal > $M2/06-dst-copy.sha        # must equal the source main/wal hashes
```
- **Abort if** any of these:
  - a holder or process appears;
  - any source hash changed;
  - the destination main or WAL hash differs from the source;
  - `$DST-wal` is missing (the WAL-aware copy wasn't established).
- On abort, leave the destination in place as an unbound copy and leave the binding unchanged.

### Step 7: integrity and full row-level parity (Agent)
This runs **before** any binding change.
1. Take a cold copy of the destination into scratch, so the inventory doesn't touch it:
   ```bash
   S=$(mktemp -d "${TMPDIR%/}/proofmeter-m2-XXXXXX")
   cp -p $DST $S/n.sqlite; cp -p $DST-wal $S/n.sqlite-wal
   node $AUD/m2-prep/inv-m2.mjs $S/n.sqlite > $M2/07-inv-dst.json || { echo "INCIDENT: inventory failed"; exit 2; }
   test -s $M2/07-inv-dst.json || { echo "INCIDENT: empty inventory"; exit 2; }
   python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $M2/07-inv-dst.json > $M2/07-parity.txt; echo "exit=$?" >> $M2/07-parity.txt
   ```
2. Expected: every key and every table `MATCH`, then `CLASS=A`, `PARITY_PASS`, `exit=0`.
- **Abort if** integrity is not `ok`, any key is `DIFF`, there is any unresolved row or lease, or the script exits non-zero.

### Step 8: back up the configuration (Agent writes to `$M2` only)
```bash
cp -p $BIND  $M2/08-binding.before.json
cp -p $PSESS $M2/08-plugin-session.before.json
shasum -a 256 $BIND $PSESS > $M2/08-configs-before.sha
```

### Step 9: path and realpath checks, repeated after creation (Agent)
This is the final repeat. The same checks ran before step 4 (step 1), and again immediately after `mkdir` (step 4), before the copy.
```bash
realpath $DST_DIR                         # must be exactly /Users/joseph/.proofmeter/plugin-data/codex
for p in /Users /Users/joseph /Users/joseph/.proofmeter /Users/joseph/.proofmeter/plugin-data $DST_DIR; do
  test -L "$p" && echo "SYMLINK $p"; done  # expect no output
stat -f '%l %N' $DST $DST-wal             # link count 1 each
```
- **Abort if** the realpath differs, any symlink is found, or a link count is greater than 1.

### Step 10: cutover (Owner, a single edit window, no process running)
1. Rewrite the **one** binding, keeping mode 0600:
   ```json
   {"session":"0xebe5ce4c139262cc6743cf0ed686744d9edac33f","journal":"/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite"}
   ```
2. Rewrite `$PSESS`, and optionally `chmod 600`:
   ```json
   {"runtime":"codex","sessionAddress":"0xebe5ce4c139262cc6743cf0ed686744d9edac33f","mcpDb":"/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite","opsDb":"/Users/joseph/.proofmeter/plugin-data/codex/ops-codex.sqlite"}
   ```
3. Write the Owner Live per-run launch file `$L/run/codex-owner-live.sh`. **The Owner does this during M2. It is not created during documentation preparation.**
   - It passes the server only as per-invocation `codex -c` overrides. **`~/.codex/config.toml` and any global Codex configuration are never modified.**
   - Its `env` sets exactly these four values:
     - `MCP_DB=/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite`
     - `OPS_DB=/Users/joseph/.proofmeter/live/ops-aevum.sqlite`
     - `PROOFMETER_DISAGREEMENT_DB=/Users/joseph/.proofmeter/live/disagreements-codex.sqlite`
     - `PROOFMETER_CAPABILITY=owner_live`
   - Plus the existing signing variables from [AEVUM_FULL_DEMO_PLAN.md §5.2](AEVUM_FULL_DEMO_PLAN.md).
   - **No credentials in the file.** It may contain the keystore **path** and the password-file **path**, but never a password, key or keystore contents.
   - Mode 0700, owned by the Owner.
   - Live signing is enabled only for an approved run, as today.
   - **Do not run it.** Starting it belongs to a separately approved run, after M3.

### Step 11: post-cutover verification, read-only (Agent)
```bash
cat $BIND $PSESS > $M2/11-configs-after.txt
ls /Users/joseph/.proofmeter/sessions | grep -c "$SES"                      # exactly 1
node -e 'const j=require(process.argv[1]);const fs=require("fs");console.log(j.journal===fs.realpathSync(require("path").dirname(j.journal))+"/mcp-codex.sqlite")' $BIND
```
- Check that the binding's `journal`, the plugin session file's `mcpDb` and the Owner Live `MCP_DB` are **byte-identical** strings.
- Check that `$L/run/codex-owner-live.sh` has all four fixed values, and that it contains no secret material: `grep -Ei 'password=|private|secret_key' $L/run/codex-owner-live.sh` must find nothing other than the `PROOFMETER_KEYSTORE_PASSWORD_FILE` path. Check also that `~/.codex/config.toml` is unchanged (record its hash at step 1 and compare).
- Rerun the step 7 inventory and parity on a fresh scratch copy of N. It must still be `CLASS=A` (`exit=0`).
- Re-hash the source (main, WAL and SHM): they must still equal the M0 baseline.
- Re-run `pgrep` and `lsof` on the source and on N: both rc=1.
- **If any check fails, stop. Start no process, then classify using the rollback table. Never roll back unclassified.**
  - **Source hash mismatch** (any of O's main, WAL or SHM differs from M0): **incident**, whatever N's parity says. O can no longer be treated as the untouched original. Do not rebind anything.
  - Configuration failure (the binding and `MCP_DB` disagree, a second binding exists, or the launch file is incomplete): Scenario A rollback is allowed **only if all three Scenario A conditions in the rollback table hold**.
  - Parity `CLASS=B` (exit 1): **Scenario B. Do not rebind to O**, even if the cause looks like a configuration error.
  - Parity `CLASS=INCIDENT` (exit 2), or N unreadable: **incident. Do not rebind anything.**

### Step 12: hand-off
- M2 ends here, with no process started. Native startup and sandbox acceptance are **M3**, which needs a separate approval.
- Record `$M2/12-summary.md` with every step's result.

## Rollback (M1 closeout review §5)

**N** = `$DST` (new journal). **O** = `$SRC` (old journal). Baseline = `$AUD/m2-prep/baseline-full.json` (full rows, pinned in Appendix A).

**Rule 0: the objective test, always run first**
1. Stop every process that could open N. Confirm with `pgrep` and `lsof` (both rc=1).
2. Cold-copy N's main + WAL into a new scratch folder.
3. Run `inv-m2.mjs`. **If it exits non-zero or writes an empty file, that is an incident** (exit 2). Do not run parity on it.
   ```bash
   node $AUD/m2-prep/inv-m2.mjs $S/n.sqlite > $S/n.json || exit 2; test -s $S/n.json || exit 2
   python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $S/n.json; PARITY=$?
   ```
4. Hash O (main, WAL, SHM) and compare with M0: `SRC_OK` only if all three are equal.
5. Classify using **both** results. Never use N's file hashes, because an Owner Live startup changes the WAL even when no payment is made.

| Condition | Scenario | Action |
|---|---|---|
| **All three hold:** N parity `CLASS=A` (exit 0) **and** O's main, WAL and SHM hashes equal M0 (`SRC_OK`) **and** `pgrep`/`lsof` show no process or holder for O or N | **A**: no logical change | Restoring O is safe. (1) Restore `$M2/08-binding.before.json` to `$BIND`, and `$M2/08-plugin-session.before.json` to `$PSESS`. (2) Set Owner Live `MCP_DB` back to `$SRC`. (3) Leave N in place, **unbound**. Delete nothing. |
| `CLASS=B` (exit 1): any new or changed row in any table (any column), a schema change, a lease, or an unresolved or pre-sign row | **B**: logical change | **Never rebind to O.** Keep N canonical and fix forward (configuration, launch or sandbox). Resolve unresolved rows only with Owner Live on N (startup reconciliation or `recover_payment`). If N must move: stop everything, cold-copy main + WAL to a **new** path (never over O), require full parity between the copy and N with the same scripts (N's inventory is the new baseline), then change the single binding and both `MCP_DB` settings in one edit window. |
| N parity `CLASS=INCIDENT` (exit 2), the inventory failed or was empty, **or any O hash differs from M0** (regardless of N's parity), **or** a process or holder can't be cleared | Incident | Stop. Do not rebind anything. Escalate to the Owner with the evidence. |

**Never two active journals:**
- The binding file is the only pointer. It changes only while every process is stopped, and only to a file that passed parity.
- After any Scenario B, O is permanently retired from binding.
- After M3 acceptance, the Owner may separately approve marking O read-only (`chmod 0400`) or moving it into `live/archive/` (M1 review F4).

## Abort conditions (summary)

| # | Condition | Step |
|---|---|---|
| 1 | No written approval | 0 |
| 2 | `plugin-data` already exists, or the binding doesn't point at `$SRC` | 1, 4 |
| 3 | Any process or file holder for the source | 2, 6 |
| 4 | A source hash differs from M0, or a `-journal` file exists. After cutover this is an **incident**: no rollback to O. | 3, 6, 11, rollback |
| 5 | The WAL-aware copy is not established (WAL missing, or hash mismatch) | 6 |
| 6 | Integrity not `ok` | 7 |
| 7 | Any full-row mismatch with `baseline-full.json` (any column, schema or table) | 7, 11 |
| 8 | Unresolved payment or active lease | 7, 11 |
| 9 | Symlink or non-directory ancestor, wrong owner or mode, wrong realpath, non-empty destination, or link count > 1 (checked before step 4, immediately after `mkdir` before the copy, and again at step 9) | 1, 4, 9 |
| 10 | The binding, plugin `mcpDb` and Owner Live `MCP_DB` disagree, or a second binding exists | 11 |
| 11 | The Owner Live launch is missing any of the four fixed values | 11 |
| 12 | Helper script SHA-256 differs from Appendix A | 1 |
| 13 | `~/.codex/config.toml` changed, or the launch file contains secret material | 11 |

M2 contains no payment, recovery, revoke or Owner chain transaction.

## Appendix A: parity tooling (verbatim and pinned)

| File | SHA-256 |
|---|---|
| `inv-m2.mjs` | `33975aaa79a2b6eeb4511b50ee8513a63d1fd87efa79bde39da92d4c9e010521` |
| `parity.py` | `79a1621bdbbe3732ff828d5fcdfa8d2eaad7854d99a03d26eb501eb84e0eb9b6` |
| `baseline-full.json` | `66d62070d035979031bea7c1f8dbcbdc122a8cc13e03750a89ca862cae286b9f` |

**What the scripts do and don't do**
- Each script opens one database **read-only** (`node:sqlite` `{ readOnly: true }`).
- They run only `SELECT`, `pragma integrity_check` and `pragma table_info`.
- No writes, no checkpoint, no pragma assignment, no schema creation.
- They run only on **scratch copies**: step 7, step 11 and rollback Rule 0. Never on `$SRC` or `$DST` directly.
- A read-only open creates `-shm` next to the scratch copy only.

**Reproducing `baseline-full.json`**
- It isn't reproduced here because it contains full audit payloads.
- To rebuild it: cold-copy the source main + WAL into scratch (their hashes must equal the M0 values), then run `node inv-m2.mjs <copy>`.
- With an unchanged source, the output's SHA-256 must equal the pinned value. If it doesn't, abort and repeat M0.

### A.1 `inv-m2.mjs`

```js
// Read-only full inventory of a ProofMeter MCP journal (scratch copies only).
// Opens with node:sqlite { readOnly: true }; runs only SELECT, pragma integrity_check and pragma table_info.
// No writes, no checkpoint, no pragma assignment, no schema creation.
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const q = (s, ...a) => db.prepare(s).all(...a).map((r) => ({ ...r }));
const out = {};
out.integrity = q("pragma integrity_check");
out.schema = q("select type, name, tbl_name, sql from sqlite_schema order by type, name");
const tables = q("select name from sqlite_schema where type='table' order by name").map((r) => r.name);
out.tables = {};
for (const t of tables) {
  const cols = q(`pragma table_info("${t}")`).map((c) => c.name);
  const order = cols.map((_, i) => i + 1).join(",");
  out.tables[t] = { columns: cols, rows: q(`select * from "${t}" order by ${order}`) };
}
out.counts = Object.fromEntries(tables.map((t) => [t, out.tables[t].rows.length]));
const UNRES = ["signed","broadcast_unknown","pending","confirmed","rpc_verified","cross_verified","reverted","retry_ready","reconciliation_required"];
const PRE = ["quoted","validated","simulated"];
const ph = (a) => a.map(() => "?").join(",");
out.statesBySession = q("select session, runtime, state, count(*) c from payment_journal group by 1,2,3 order by 1,2,3");
out.unresolved = q(`select request_id, state from payment_journal where state in (${ph(UNRES)}) order by 1`, ...UNRES);
out.preSign = q(`select request_id, state from payment_journal where state in (${ph(PRE)}) order by 1`, ...PRE);
out.leases = q("select * from session_leases order by session");
out.orphanAttempts = q("select a.request_id, a.attempt from payment_attempts a left join payment_journal j using(request_id) where j.request_id is null order by 1,2");
out.attemptMismatch = q("select j.request_id from payment_journal j where j.tx_hash is not null and not exists (select 1 from payment_attempts a where a.request_id=j.request_id and a.attempt=j.attempt and a.tx_hash=j.tx_hash) order by 1");
out.orphanTransitions = q("select t.request_id, count(*) c from payment_journal_transitions t left join payment_journal j using(request_id) where j.request_id is null group by 1 order by 1");
out.lastTransitionVsState = q("select j.request_id, j.state, (select to_state from payment_journal_transitions t where t.request_id=j.request_id order by id desc limit 1) last from payment_journal j where j.state is not (select to_state from payment_journal_transitions t where t.request_id=j.request_id order by id desc limit 1) order by 1");
out.orphanAudits = q("select a.request_id from audits a left join payment_journal j using(request_id) where j.request_id is null order by 1");
out.auditMismatch = q("select a.request_id from audits a join payment_journal j using(request_id) where lower(a.tx_hash)<>lower(j.tx_hash) or a.session<>j.session or j.state<>'delivered' order by 1");
out.deliveredWithoutAudit = q("select j.request_id from payment_journal j left join audits a using(request_id) where j.state='delivered' and a.request_id is null order by 1");
out.otherSessions = q("select session from payment_journal union select session from audits union select session from session_leases order by 1");
db.close();
console.log(JSON.stringify(out, null, 1));
```

### A.2 `parity.py`

```python
#!/usr/bin/env python3
"""Full logical parity: candidate inventory vs baseline inventory (both from inv-m2.mjs).
Compares every key, including schema SQL and every column of every row of every table.
Exit codes (fail-closed):
  0 = CLASS=A        both inventories valid, identical, integrity ok, no lease/unresolved/pre-sign
  1 = CLASS=B        both inventories valid and readable, but a logical difference exists
  2 = CLASS=INCIDENT anything else: bad arguments, unreadable/empty/malformed JSON, missing
                     structure, integrity not ok, or any unexpected error"""
import json, sys

REQUIRED = {"integrity", "schema", "tables", "counts", "statesBySession", "unresolved", "preSign",
            "leases", "orphanAttempts", "attemptMismatch", "orphanTransitions", "lastTransitionVsState",
            "orphanAudits", "auditMismatch", "deliveredWithoutAudit", "otherSessions"}
TABLES = {"payment_journal", "payment_attempts", "payment_journal_transitions", "audits", "session_leases"}

def incident(msg):
    print(f"CLASS=INCIDENT ({msg})"); print("PARITY_FAIL"); sys.exit(2)

def load(path):
    try:
        with open(path) as fh:
            text = fh.read()
    except Exception as e:
        incident(f"cannot read {path}: {type(e).__name__}")
    if not text.strip():
        incident(f"empty inventory {path}")
    try:
        d = json.loads(text)
    except Exception:
        incident(f"malformed JSON {path}")
    if not isinstance(d, dict) or not REQUIRED.issubset(d):
        incident(f"missing inventory keys in {path}")
    t = d["tables"]
    if not isinstance(t, dict) or not TABLES.issubset(t):
        incident(f"missing tables in {path}")
    for name in TABLES:
        if not isinstance(t[name], dict) or not isinstance(t[name].get("rows"), list) or not isinstance(t[name].get("columns"), list):
            incident(f"malformed table {name} in {path}")
    return d

def main():
    if len(sys.argv) != 3:
        incident("usage: parity.py <baseline.json> <candidate.json>")
    base, cand = load(sys.argv[1]), load(sys.argv[2])
    if base.get("integrity") != [{"integrity_check": "ok"}]:
        incident("baseline integrity not ok")
    if cand.get("integrity") != [{"integrity_check": "ok"}]:
        incident("candidate integrity not ok")
    keys = sorted(set(base) | set(cand))
    diff = [k for k in keys if base.get(k) != cand.get(k)]
    for k in keys:
        print(f"{k}: {'DIFF' if k in diff else 'MATCH'}")
    for name in sorted(set(base["tables"]) | set(cand["tables"])):
        same = base["tables"].get(name) == cand["tables"].get(name)
        print(f"  table {name}: {'MATCH' if same else 'DIFF'}")
    clean = cand["leases"] == [] and cand["unresolved"] == [] and cand["preSign"] == []
    if not diff and clean:
        print("CLASS=A (no logical change)"); print("PARITY_PASS"); sys.exit(0)
    print("CLASS=B (logical change, lease or unresolved row)"); print("PARITY_FAIL"); sys.exit(1)

try:
    main()
except SystemExit:
    raise
except BaseException as e:
    incident(f"unexpected error: {type(e).__name__}")
```
