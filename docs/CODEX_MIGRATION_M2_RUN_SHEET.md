# Codex journal migration: M2 run sheet

**Status: PREPARED, NOT APPROVED.** This document does not authorize M2. Running it needs the Owner's separate written approval (step 0).

## Sources

| Document | Role |
|---|---|
| M1 closeout review (`~/proofmeter-audit/codex-migration/m1/M1_CLOSEOUT_REVIEW.md`) | **Authoritative** for prerequisites (§4) and rollback rules (§5) |
| M0 forensic inventory (`…/m0/CODEX_JOURNAL_FORENSIC_M0.md`, `inv-normal.json`) | Baseline |
| M1 rehearsal (`…/m1/CODEX_MIGRATION_M1_REHEARSAL.md`, `rehearse-out.json`) | Rehearsed procedure |
| [CODEX_MIGRATION_READINESS.md](CODEX_MIGRATION_READINESS.md) | Context. WAL rules corrected after M0. |
| Code | `main` `769b6d9`: `packages/mcp-server/src/{main,session-binding,capability,audit-store}.ts`, `plugins/shared/plugin-env.mjs` |

**Helper scripts** (in `~/proofmeter-audit/codex-migration/m2-prep/`, mode 0600):
- `inv-m2.mjs`: the M0 inventory with the `wal_checkpoint` line removed (`grep -c checkpoint` returns 0). It opens read-only through `node:sqlite`.
- `parity.py`: compares an inventory against `m0/inv-normal.json` key by key. It exits 0 only when every key matches and integrity is `ok`, leases are empty, and there are 0 unresolved and 0 pre-sign rows. Running it on the M1 inventory gives `PARITY_PASS`.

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
| Logical validity | `$DST`, via a scratch copy | `integrity_check` = `ok` **and** `parity.py` = `PARITY_PASS` against M0 (step 7, again at step 11). **Both are mandatory even when the hashes match.** Matching hashes don't prove SQLite can read the WAL, and after any open the destination WAL may legitimately change. |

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
shasum -a 256 $AUD/m2-prep/inv-m2.mjs $AUD/m2-prep/parity.py > $M2/01-tooling.sha   # must equal Appendix A
```
- Expected: the binding's `journal` equals `$SRC`, and `plugin-sessions` `mcpDb` equals `$SRC`.
- **Abort if** `plugin-data` exists, or the binding points anywhere else.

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
```bash
stat -f '%N %Sp %Su' /Users/joseph/.proofmeter/plugin-data $DST_DIR > $M2/04-dst-dir.txt
ls -A $DST_DIR | wc -l                                              # 0
```
- **Abort if** either folder already existed, the mode isn't `drwx------`, the owner isn't the Owner's user, or the folder isn't empty.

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
   node $AUD/m2-prep/inv-m2.mjs $S/n.sqlite > $M2/07-inv-dst.json
   python3 -I $AUD/m2-prep/parity.py $AUD/m0/inv-normal.json $M2/07-inv-dst.json | tee $M2/07-parity.txt
   ```
2. Expected: every key `MATCH`, then `PARITY_PASS` (exit 0).
- **Abort if** integrity is not `ok`, any key is `DIFF`, there is any unresolved row or lease, or the script exits non-zero.

### Step 8: back up the configuration (Agent writes to `$M2` only)
```bash
cp -p $BIND  $M2/08-binding.before.json
cp -p $PSESS $M2/08-plugin-session.before.json
shasum -a 256 $BIND $PSESS > $M2/08-configs-before.sha
```

### Step 9: path and realpath checks (Agent)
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
- Rerun the step 7 inventory and parity on a fresh scratch copy: it must still be `PARITY_PASS`.
- Re-hash the source: it must still equal the M0 baseline.
- **Abort and roll back (Scenario A) if** any of these:
  - the binding and `MCP_DB` disagree;
  - a second binding exists;
  - the launch configuration is incomplete;
  - parity fails.

### Step 12: hand-off
- M2 ends here, with no process started. Native startup and sandbox acceptance are **M3**, which needs a separate approval.
- Record `$M2/12-summary.md` with every step's result.

## Rollback (M1 closeout review §5)

**N** = `$DST` (new journal). **O** = `$SRC` (old journal). Baseline = `$AUD/m0/inv-normal.json`.

**Rule 0: the objective test, always run first**
1. Stop every process that could open N. Confirm with `pgrep` and `lsof` (both rc=1).
2. Cold-copy N's main + WAL into a new scratch folder.
3. Run `inv-m2.mjs`, then `parity.py` against the baseline.
4. The decision depends only on that exit code. Never use N's file hashes, because an Owner Live startup changes the WAL even when no payment is made.

| Parity result | Scenario | Action |
|---|---|---|
| `PARITY_PASS` (exit 0) | **A**: no logical change | Restoring O is safe. (1) Restore `$M2/08-binding.before.json` to `$BIND`, and `$M2/08-plugin-session.before.json` to `$PSESS`. (2) Set Owner Live `MCP_DB` back to `$SRC`. (3) Check the source hashes still equal M0. (4) Leave N in place, **unbound**. Delete nothing. |
| `PARITY_FAIL` with any new journal, attempt, transition or audit row, or any lease | **B**: new logical rows | **Never rebind to O.** Keep N canonical and fix forward (configuration, launch or sandbox). Resolve unresolved rows only with Owner Live on N (startup reconciliation or `recover_payment`). If N must move: stop everything, cold-copy main + WAL to a **new** path (never over O), require full parity between the copy and N with the same scripts (N's inventory is the new baseline), then change the single binding and both `MCP_DB` settings in one edit window. |
| `PARITY_FAIL` with only integrity failure, or N unreadable | Incident | Stop. Do not rebind anything. Escalate to the Owner with the evidence. |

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
| 4 | A source hash differs from M0, or a `-journal` file exists | 3, 6, 11 |
| 5 | The WAL-aware copy is not established (WAL missing, or hash mismatch) | 6 |
| 6 | Integrity not `ok` | 7 |
| 7 | Any row-level mismatch with M0 | 7, 11 |
| 8 | Unresolved payment or active lease | 7, 11 |
| 9 | Symlink, wrong realpath, or link count > 1 | 9 |
| 10 | The binding, plugin `mcpDb` and Owner Live `MCP_DB` disagree, or a second binding exists | 11 |
| 11 | The Owner Live launch is missing any of the four fixed values | 11 |
| 12 | Helper script SHA-256 differs from Appendix A | 1 |
| 13 | `~/.codex/config.toml` changed, or the launch file contains secret material | 11 |

M2 contains no payment, recovery, revoke or Owner chain transaction.

## Appendix A: parity tooling (verbatim)

The exact helper scripts are reproduced below. Recreate them with these contents and confirm the SHA-256 before use (`shasum -a 256`). Each script opens one database **read-only** (`node:sqlite` `{ readOnly: true }`), and it runs only `SELECT` statements, `pragma integrity_check` and the read-only `pragma journal_mode` query. Neither script writes, checkpoints, sets a pragma or creates a schema. They are run only against scratch copies (step 7, step 11, rollback Rule 0), never against `$SRC` or `$DST` directly. A read-only open creates a `-shm` file next to the scratch copy; that is SQLite's shared-memory index, not database content.

| File | SHA-256 |
|---|---|
| `inv-m2.mjs` | `a5be03061906963017d5507df053ed37fadbd04cce6d3e639f52b829a9410b02` |
| `parity.py` | `42d6cfe24d3c3b18d5c1fac9fb635a75b6e15b5c0c6284ed9071461309138fec` |

`parity.py` compares every logical key of the inventory with `m0/inv-normal.json`: integrity, counts, states by session, unresolved, pre-sign, **every journal row**, leases, **every attempt row**, every transition path, last transition vs state, the orphan sets, audit-vs-journal mismatches, delivered rows without an audit, and distinct sessions. It reports `PARITY_PASS` and exits 0 only if all of them match **and** integrity is `ok`, leases are empty, and there are 0 unresolved and 0 pre-sign rows. Run against the M1 rehearsal inventory, it returned `PARITY_PASS`.

### A.1 `inv-m2.mjs`

```js
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const q = (s, ...a) => db.prepare(s).all(...a);
const out = {};
out.sqlite = process.versions.sqlite; out.node = process.version;
out.schema = q("select type,name,tbl_name from sqlite_schema order by type,name");
out.integrity = q("pragma integrity_check");
out.journal_mode = q("pragma journal_mode");
const tables = q("select name from sqlite_schema where type='table' and name not like 'sqlite_%'").map(r=>r.name);
out.counts = Object.fromEntries(tables.map(t => [t, q(`select count(*) c from "${t}"`)[0].c]));
out.statesBySession = q("select session, runtime, state, count(*) c from payment_journal group by 1,2,3");
const UNRES = ["signed","broadcast_unknown","pending","confirmed","rpc_verified","cross_verified","reverted","retry_ready","reconciliation_required"];
const PRE = ["quoted","validated","simulated"];
const ph = a => a.map(()=>"?").join(",");
out.unresolved = q(`select request_id,state,tx_hash,reason,attempt from payment_journal where state in (${ph(UNRES)})`, ...UNRES);
out.preSign = q(`select request_id,state,reason from payment_journal where state in (${ph(PRE)})`, ...PRE);
out.journal = q("select request_id,session,state,tx_hash,nonce,attempt,amount_raw,resource,created_at,updated_at from payment_journal order by created_at");
out.leases = q("select * from session_leases");
out.orphanAttempts = q("select a.request_id,a.attempt from payment_attempts a left join payment_journal j using(request_id) where j.request_id is null");
out.attemptMismatch = q("select j.request_id, j.tx_hash jt, a.tx_hash at, j.attempt ja, (select max(attempt) from payment_attempts x where x.request_id=j.request_id) amax, (select count(*) from payment_attempts x where x.request_id=j.request_id) acount from payment_journal j left join payment_attempts a on a.request_id=j.request_id and a.attempt=j.attempt");
out.attempts = q("select request_id,attempt,tx_hash,nonce,receipt_status,outcome from payment_attempts order by created_at");
out.orphanTransitions = q("select t.request_id,count(*) c from payment_journal_transitions t left join payment_journal j using(request_id) where j.request_id is null group by 1");
out.transitionPaths = q("select request_id, group_concat(coalesce(from_state,'∅')||'>'||to_state, ' ') path, count(*) n from (select * from payment_journal_transitions order by id) group by request_id");
out.lastTransitionVsState = q("select j.request_id,j.state,(select to_state from payment_journal_transitions t where t.request_id=j.request_id order by id desc limit 1) last from payment_journal j");
out.orphanAudits = q("select a.request_id from audits a left join payment_journal j using(request_id) where j.request_id is null");
out.auditMismatch = q("select a.request_id,a.tx_hash,j.tx_hash jt,a.session,j.session js,j.state from audits a join payment_journal j using(request_id) where lower(a.tx_hash)<>lower(j.tx_hash) or a.session<>j.session or j.state<>'delivered'");
out.deliveredWithoutAudit = q("select j.request_id from payment_journal j left join audits a using(request_id) where j.state='delivered' and a.request_id is null");
out.otherSessions = q("select distinct session from payment_journal union select distinct session from audits union select distinct session from session_leases");
console.log(JSON.stringify(out, null, 1));
```

### A.2 `parity.py`

```python
#!/usr/bin/env python3
"""Logical parity of an inventory JSON against the M0 baseline. Exit 0 only on full parity."""
import json, sys
base, cand = (json.load(open(p)) for p in sys.argv[1:3])
KEYS = ["integrity","counts","statesBySession","unresolved","preSign","journal","leases","attempts",
        "transitionPaths","lastTransitionVsState","orphanAttempts","orphanTransitions","orphanAudits",
        "auditMismatch","deliveredWithoutAudit","otherSessions"]
bad = [k for k in KEYS if base.get(k) != cand.get(k)]
for k in KEYS: print(f"{k}: {'MATCH' if k not in bad else 'DIFF'}")
ok = not bad and cand["integrity"] == [{"integrity_check": "ok"}] and cand["leases"] == [] and cand["unresolved"] == [] and cand["preSign"] == []
print("PARITY_PASS" if ok else "PARITY_FAIL")
sys.exit(0 if ok else 1)
```
