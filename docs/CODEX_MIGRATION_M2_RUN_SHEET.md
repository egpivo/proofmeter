# Codex journal migration: M2 run sheet

**Status: EXECUTED / PASS** (2026-11-30). Evidence: `~/proofmeter-audit/codex-migration/m2/attempt-20261130T084554Z/` (`12-summary.md`: Steps 0–11 OK, `STEP11_OK`, no process started, no `--run`). Run sheet at execution: `abad927ba9c8939f85594022481854fa02e00b4b`. This file **preserves the historical M2 procedure**. It does not authorize a second cutover. A new run still needs the Owner's separate written approval (step 0). After M2, plugin acceptance is the reduced checklist in [plugins/ACCEPTANCE.md](../plugins/ACCEPTANCE.md) §C, not the Step 12 M3 pre-start gate below.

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
  - **Duplicate JSON keys at any depth are an incident (`2`).** They are rejected with an `object_pairs_hook`, which `json` calls for every nested object. Python's default parser keeps the **last** value, so `{"reason":"changed","reason":"<baseline value>"}` would otherwise hide a real difference and produce a false `CLASS=A`. Tested: a duplicate `reason` inside a journal row, where the default parser shows only the baseline value → `2`; a duplicate top-level key → `2`; a duplicate in the baseline file → `2`.
  - **Everything else is `2`**: missing arguments; an unreadable, empty or malformed file; any structural deviation; integrity not `ok`; or any unexpected error.
  - Structural deviations include: a required key missing or of the wrong type; `schema` not a non-empty list of `{type,name,tbl_name,sql}`; the table set differing from the schema's tables; `counts` not a dict that matches each table's row count; any derived check whose entries don't have **exactly** the expected fields and types (for example `orphanAttempts` = `{request_id: str, attempt: int}`, `lastTransitionVsState` = `{request_id: str, state: str, last: str|null}`, `leases` = `{session, owner: str; pid, acquired_at_ms, expires_at_ms: int}`); a table without unique string `columns`; any row whose keys don't exactly match its table's `columns`.
  - All exit paths were tested: same → 0, changed row → 1; missing file, empty, malformed JSON, wrong structure, `schema: null`, `counts: null`, a derived check given as a string, a row with a missing or extra column, a count mismatch, empty schema, tables differing from schema, empty integrity, no arguments and bad integrity → 2; an added row → 1.
- `baseline-full.json`: the pinned full baseline. It was built with `inv-m2.mjs` from a cold copy of the source whose main and WAL hashes equal M0 (`f1c1d714…`, `aa60cb7c…`).
- **Sensitivity was tested on scratch copies.** Changing any single one of these was classified `CLASS=B`: journal `reason`, attempt `receipt_block_hash`, transition `note`, audit `audit_json`, or inserting a lease row. An unchanged copy gives `CLASS=A`.
- The SHA-256 of all three files is pinned in Appendix A, and step 1 checks it, failing closed.

## Fixed values

```bash
SES=0xebe5ce4c139262cc6743cf0ed686744d9edac33f
REPO=/Users/joseph/workspaces/github/spatprca/proofmeter   # the checkout that holds this run sheet
APPROVED_COMMIT=REPLACE_WITH_APPROVED_FULL_SHA   # set at step 0 to the full SHA named in the written approval; step 1 aborts if HEAD differs
L=/Users/joseph/.proofmeter/live
SRC=$L/mcp-codex-aevum.sqlite                        # old journal O (never written, never opened by SQLite)
DST_DIR=/Users/joseph/.proofmeter/plugin-data/codex
DST=$DST_DIR/mcp-codex.sqlite                        # new journal N
BIND=/Users/joseph/.proofmeter/sessions/$SES.json
PSESS=/Users/joseph/.proofmeter/plugin-sessions/codex.json
NEWJ=/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite   # = DST
LAUNCH=$L/run/codex-owner-live.sh
LAUNCH_ENV=$L/run/codex-owner-live.env.json
# launcher hash: PIN_LAUNCHER in the shell helpers (Appendix B)
AUD=/Users/joseph/proofmeter-audit/codex-migration
M2=$AUD/m2/attempt-$(date -u +%Y%m%dT%H%M%SZ)   # a new evidence folder per attempt; set ONCE and reuse the same value
# M0 source hashes: PIN_M0_* in the shell helpers; checked only via check_pinned (fresh manifest per check)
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

Every step must produce the evidence named for it, saved under `$M2/`. **Any abort condition stops the run.** Nothing is ever deleted or overwritten:
- Each attempt gets its own evidence folder (`$M2`). Creating it fails if it already exists.
- Every evidence file is written once, into that new folder.
- Earlier attempts' folders are kept untouched.

Every command block below fails closed. A check never just records a failure; it ends the block with a non-zero exit (`exit 1`, or `exit 2` for an incident), and the next step must not start.

### Shell helpers (define once, in the same shell, before step 1)
These functions are used by steps 1, 2, 3, 6, 9, 11 and rollback Rule 0. `assert_quiet` writes six evidence files per call. It requires that they don't exist yet and can be created, and that the status of each command is recorded, so any evidence I/O failure is an incident (2). Each one returns `0` only when its exact success condition holds, `1` for a precondition failure, and `2` for anything it can't interpret (an incident). Callers must stop on any non-zero result: `helper … || exit $?`.
```bash
# No ProofMeter process and no holder of the given files.
# pgrep and lsof: only status 1 with EMPTY stdout and EMPTY stderr means "none". Any byte on stderr
# (with or without a trailing newline) is an incident. Statuses are written to separate *.status files.
assert_quiet() {   # usage: assert_quiet <evidence-prefix> <file>...
  local pfx=$1; shift
  local d; d=$(dirname "$pfx")
  test -d "$d" && test ! -L "$d" && test -w "$d" || { echo "INCIDENT: evidence folder $d unusable"; return 2; }
  local x
  for x in pgrep.out pgrep.err pgrep.status lsof.out lsof.err lsof.status; do
    test ! -e "$pfx-$x" && test ! -L "$pfx-$x" || { echo "INCIDENT: evidence $pfx-$x already exists"; return 2; }
    : > "$pfx-$x" || { echo "INCIDENT: cannot create $pfx-$x"; return 2; }
  done
  # the status is written INSIDE the redirected group: if a redirection fails, the group never runs,
  # the status file stays empty, and that is detected below as an incident
  { pgrep -fl 'mcp-server/dist/main.js|server/launch.mjs|mcp-server.mjs'; echo $? > "$pfx-pgrep.status"; } > "$pfx-pgrep.out" 2> "$pfx-pgrep.err"
  local prc; prc=$(cat "$pfx-pgrep.status" 2>/dev/null) || { echo "INCIDENT: pgrep status unreadable"; return 2; }
  case "$prc" in 0|1) ;; *) echo "INCIDENT: pgrep status '$prc'"; return 2 ;; esac
  if [ "$prc" = 0 ]; then echo "ABORT: ProofMeter process running"; return 1; fi
  if [ -s "$pfx-pgrep.out" ] || [ -s "$pfx-pgrep.err" ]; then echo "INCIDENT: pgrep output or diagnostics"; return 2; fi
  for x in "$@"; do test -e "$x" || { echo "INCIDENT: missing $x"; return 2; }; done
  { lsof -- "$@"; echo $? > "$pfx-lsof.status"; } > "$pfx-lsof.out" 2> "$pfx-lsof.err"
  local lrc; lrc=$(cat "$pfx-lsof.status" 2>/dev/null) || { echo "INCIDENT: lsof status unreadable"; return 2; }
  case "$lrc" in 0|1) ;; *) echo "INCIDENT: lsof status '$lrc'"; return 2 ;; esac
  if [ "$lrc" = 0 ] || [ -s "$pfx-lsof.out" ]; then echo "ABORT: file held open"; return 1; fi
  if [ -s "$pfx-lsof.err" ]; then echo "INCIDENT: lsof diagnostics"; return 2; fi
  return 0
}
# Every listed directory exists, is not a symlink, its realpath is exactly itself (no symlinked parent),
# and no group/other write bit is set. It must be owned by the Owner. The ONLY exception is the system
# parent /Users, which may be owned by root. $HOME, ~/.proofmeter, $L, $L/run and everything below are Owner-only.
assert_real_dirs() { # usage: assert_real_dirs <dir>...
  local p owner mode
  for p in "$@"; do
    test ! -L "$p" && test -d "$p" || { echo "ABORT: $p is not a real directory"; return 1; }
    test "$(realpath "$p")" = "$p" || { echo "ABORT: $p resolves elsewhere"; return 1; }
    owner=$(stat -f '%Su' "$p") || { echo "INCIDENT: stat $p"; return 2; }
    case "$p" in
      /Users) [ "$owner" = root ] || [ "$owner" = "$(id -un)" ] || { echo "ABORT: $p owned by $owner"; return 1; } ;;
      *)      [ "$owner" = "$(id -un)" ] || { echo "ABORT: $p owned by $owner (must be the Owner)"; return 1; } ;;
    esac
    mode=$(stat -f '%Lp' "$p") || { echo "INCIDENT: stat $p"; return 2; }
    [ $(( 8#$mode & 8#022 )) -eq 0 ] || { echo "ABORT: $p is group/other-writable (mode $mode)"; return 1; }
  done
}
# Every listed file is a regular, non-symlink file whose realpath is exactly itself, with link count 1,
# owned by the Owner, and not group/other-writable.
assert_real_files() { # usage: assert_real_files <file>...
  local p mode
  for p in "$@"; do
    test ! -L "$p" && test -f "$p" || { echo "ABORT: $p is not a regular non-symlink file"; return 1; }
    test "$(realpath "$p")" = "$p" || { echo "ABORT: $p resolves elsewhere"; return 1; }
    test "$(stat -f '%l' "$p")" = 1 || { echo "ABORT: $p has link count != 1"; return 1; }
    test "$(stat -f '%Su' "$p")" = "$(id -un)" || { echo "ABORT: $p not owned by the Owner"; return 1; }
    mode=$(stat -f '%Lp' "$p") || { echo "INCIDENT: stat $p"; return 2; }
    [ $(( 8#$mode & 8#022 )) -eq 0 ] || { echo "ABORT: $p is group/other-writable (mode $mode)"; return 1; }
  done
}
# Binding and plugin session file name exactly the expected journal for this session.
assert_configs() { # usage: assert_configs <expected-journal-path>
  python3 -I - "$BIND" "$PSESS" "$SES" "$1" <<'PY'
import json, sys
bind, psess, ses, want = sys.argv[1:5]
try:
    b = json.load(open(bind)); p = json.load(open(psess))
except Exception as e:
    print(f"INCIDENT: unreadable config: {type(e).__name__}"); sys.exit(2)
errs = []
if not isinstance(b, dict) or set(b) != {"session", "journal"}: errs.append("binding keys")
elif b["session"] != ses: errs.append("binding session")
elif b["journal"] != want: errs.append(f"binding journal != {want}")
if not isinstance(p, dict) or p.get("runtime") != "codex": errs.append("plugin runtime")
elif str(p.get("sessionAddress", "")).lower() != ses: errs.append("plugin sessionAddress")
elif p.get("mcpDb") != want: errs.append(f"plugin mcpDb != {want}")
if errs: print("ABORT: " + "; ".join(errs)); sys.exit(1)
print("CONFIGS_OK")
PY
}
# The Owner Live launch is exactly the pinned launcher plus the strict env file, in real Owner-only
# directories, and the launcher's OWN --dry-run output is exactly the required environment.
# Used at step 10.1 (BEFORE the binding changes), step 11, and the M3 pre-start gate.
assert_launch() { # usage: assert_launch <evidence-prefix>
  local pfx=$1 x
  for x in effective-env.json effective-env.err effective-env.check env-raw.check launcher.check; do
    test ! -e "$pfx-$x" && test ! -L "$pfx-$x" || { echo "INCIDENT: evidence $pfx-$x already exists"; return 2; }
  done
  assert_real_dirs /Users/joseph/.proofmeter "$L" "$L/run" || return 1
  assert_real_files "$LAUNCH" "$LAUNCH_ENV" || return 1
for f in "$LAUNCH" "$LAUNCH_ENV"; do
  test -f "$f" && test ! -L "$f" || { echo "ABORT: $f missing, not a regular file, or a symlink"; return 1; }
  test "$(stat -f '%Su' "$f")" = "$(id -un)" || { echo "ABORT: owner of $f"; return 1; }
  test "$(stat -f '%l' "$f")" = 1 || { echo "ABORT: link count of $f"; return 1; }
done
test "$(stat -f '%Lp' "$LAUNCH")" = 700 || { echo "ABORT: launcher mode must be 700"; return 1; }
test "$(stat -f '%Lp' "$LAUNCH_ENV")" = 600 || { echo "ABORT: env file mode must be 600"; return 1; }
printf '%s  %s\n' "$PIN_LAUNCHER" "$LAUNCH" | shasum -a 256 -c > "$pfx-launcher.check" 2>&1 || { echo "ABORT: launcher differs from the pinned template"; return 1; }
"$LAUNCH" --dry-run > $pfx-effective-env.json 2> $pfx-effective-env.err || { echo "ABORT: launcher dry-run failed"; return 1; }
test ! -s $pfx-effective-env.err || { echo "INCIDENT: launcher dry-run diagnostics"; return 2; }
python3 -I - $pfx-effective-env.json "$NEWJ" "$REPO" <<'PYCHECK' > $pfx-effective-env.check || { cat $pfx-effective-env.check; return 1; }
import json, re, sys
path, newj, repo = sys.argv[1:4]
try:
    d = json.load(open(path))
except Exception as e:
    print(f"INCIDENT: unreadable dry-run output: {type(e).__name__}"); sys.exit(2)
want = {"PROOFMETER_RUNTIME": "codex", "PROOFMETER_SESSION_ADDRESS": "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F",
        "PROOFMETER_SIGNER": "keystore", "PROOFMETER_KEYSTORE_PATH": "/Users/joseph/.foundry/keystores/pm-codex",
        "PROOFMETER_KEYSTORE_PASSWORD_FILE": "/Users/joseph/.proofmeter/secrets/pm-codex.password",
        "PROOFMETER_PROVIDER_URL": "http://127.0.0.1:8402", "MCP_DB": newj,
        "OPS_DB": "/Users/joseph/.proofmeter/live/ops-aevum.sqlite",
        "PROOFMETER_DISAGREEMENT_DB": "/Users/joseph/.proofmeter/live/disagreements-codex.sqlite",
        "PROOFMETER_CAPABILITY": "owner_live"}
if not isinstance(d, dict) or set(d) != {"repo", "env"} or d["repo"] != repo or d["env"] != want:
    print("ABORT: effective Owner Live environment differs from the required values"); sys.exit(1)
if any(re.search(r"0x[0-9a-fA-F]{64}", v) for v in d["env"].values()):
    print("ABORT: 32-byte hex value in the environment"); sys.exit(1)
print("EFFECTIVE_ENV_OK")
PYCHECK
grep -qx EFFECTIVE_ENV_OK $pfx-effective-env.check || { echo "ABORT: effective env not confirmed"; return 1; }
# raw env file: duplicate keys are rejected (a hidden earlier duplicate could carry a secret)
python3 -I - "$LAUNCH_ENV" <<'PYRAW' > $pfx-env-raw.check || { cat $pfx-env-raw.check; return 1; }
import json, re, sys
def no_dupes(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate key")
    return dict(pairs)
try:
    raw = open(sys.argv[1]).read()
    d = json.loads(raw, object_pairs_hook=no_dupes)
except Exception as e:
    print(f"ABORT: env file rejected: {e}"); sys.exit(1)
if re.search(r"0x[0-9a-fA-F]{64}", raw):
    print("ABORT: 32-byte hex value in env file"); sys.exit(1)
print("ENV_RAW_OK")
PYRAW
grep -qx ENV_RAW_OK $pfx-env-raw.check || { echo "ABORT: raw env file not confirmed"; return 1; }
  return 0
}
# --- Trust anchors: these literal hashes are part of the reviewed, Owner-approved run sheet commit. ---
# They are never read back from an evidence file, so editing evidence cannot change what is trusted.
PIN_INV=33975aaa79a2b6eeb4511b50ee8513a63d1fd87efa79bde39da92d4c9e010521
PIN_PARITY=f5542f395f05d868bc239dd5af0560940e238786f8c40eb1e683cf48939e1e31
PIN_BASELINE=66d62070d035979031bea7c1f8dbcbdc122a8cc13e03750a89ca862cae286b9f
PIN_LAUNCHER=da99c325f47f5521e69e24aa70d253fe0f03c71a2526162543d29d8626166136
PIN_M0_MAIN=f1c1d714b195aa1795c50ed2db1795613d868a07340cbf0b1a563384fdfebdcf
PIN_M0_WAL=aa60cb7cadd310d3860845962c70a0aa4c1a8a4e35b0f00f78fcc40644dfa78c
PIN_M0_SHM=efd842898fb681c6f16fbce70bbc89c2615905f88abf9fd65886df4e5278f6ce
# Writes fresh manifests from the PIN_* constants into a NEW evidence folder and checks them.
# Never reuses a manifest written by an earlier step or phase.
check_pinned() { # usage: check_pinned <evidence-prefix> tooling|m0
  local out=$1-pinned-$2.sha
  test ! -e "$out" && test ! -L "$out" || { echo "INCIDENT: $out already exists"; return 2; }
  case "$2" in
    tooling) printf '%s  %s\n' "$PIN_INV" "$AUD/m2-prep/inv-m2.mjs" "$PIN_PARITY" "$AUD/m2-prep/parity.py" \
               "$PIN_BASELINE" "$AUD/m2-prep/baseline-full.json" "$PIN_LAUNCHER" "$AUD/m2-prep/codex-owner-live.sh" > "$out" ;;
    m0)      printf '%s  %s\n' "$PIN_M0_MAIN" "$SRC" "$PIN_M0_WAL" "$SRC-wal" "$PIN_M0_SHM" "$SRC-shm" > "$out" ;;
    *) echo "INCIDENT: unknown manifest $2"; return 2 ;;
  esac || { echo "INCIDENT: cannot write $out"; return 2; }
  shasum -a 256 -c "$out" > "$out.check" 2>&1 || { echo "ABORT: $2 hashes differ from the pinned values"; return 1; }
}
# Byte comparison with fail-closed error handling: 0 identical, 1 different, 2 any error (incident).
same_bytes() { # usage: same_bytes <a> <b>
  cmp -s -- "$1" "$2"; local rc=$?
  case $rc in 0) return 0 ;; 1) echo "ABORT: $1 differs from $2"; return 1 ;; *) echo "INCIDENT: cmp error $rc on $1 / $2"; return 2 ;; esac
}
# No SQLite rollback journal may exist next to any listed database (it would be missed by a main+WAL copy).
assert_no_rollback_journal() { # usage: assert_no_rollback_journal <db>...
  local db
  for db in "$@"; do
    test ! -e "$db-journal" && test ! -L "$db-journal" || { echo "ABORT: $db-journal exists"; return 1; }
  done
}
```

### Step 0: approval (Owner)
- Written approval that names this document's commit hash.
- **Abort if** there is no approval.

### Step 1: preflight, read-only (Agent)
```bash
mkdir -m 700 -p $AUD/m2 || exit 1                                    # parent may already hold earlier attempts
mkdir -m 700 $M2 || { echo "ABORT: evidence folder $M2 exists or cannot be created"; exit 1; }   # no -p: never reuse
test -z "$(ls -A $M2)" || { echo "ABORT: evidence folder not empty"; exit 1; }
git -C "$REPO" rev-parse HEAD                    > $M2/01-repo-head.txt || exit 1
test "$(git -C "$REPO" remote get-url origin)" = "https://github.com/egpivo/proofmeter.git" \
  || test "$(git -C "$REPO" remote get-url origin)" = "git@github.com:egpivo/proofmeter.git" || { echo "ABORT: unexpected origin"; exit 1; }
test -z "$(git -C "$REPO" status --porcelain)" || { echo "ABORT: dirty worktree"; exit 1; }
git -C "$REPO" merge-base --is-ancestor 769b6d9d538e66599c35edd49ed3968965817e34 HEAD || { echo "ABORT: HEAD does not contain main 769b6d9"; exit 1; }
test "$(git -C "$REPO" rev-parse HEAD)" = "$APPROVED_COMMIT" || { echo "ABORT: HEAD is not the Owner-approved commit"; exit 1; }
ls -la /Users/joseph/.proofmeter                   > $M2/01-proofmeter-ls.txt
test ! -e /Users/joseph/.proofmeter/plugin-data && echo ABSENT > $M2/01-plugin-data.txt
cp -p $BIND  $M2/01-binding.json  || exit 1
cp -p $PSESS $M2/01-plugin-session.json || exit 1
assert_configs "$SRC" > $M2/01-configs-check.txt || { cat $M2/01-configs-check.txt; exit 1; }   # journal == mcpDb == $SRC, session == $SES
test "$(ls /Users/joseph/.proofmeter/sessions | grep -cx "$SES.json")" = 1 || { echo "ABORT: binding count"; exit 1; }
shasum -a 256 ~/.codex/config.toml                 > $M2/01-codex-config.sha || exit 1
check_pinned $M2/01 tooling || exit $?          # literal PIN_* constants from this run sheet
```
- `assert_configs` must print `CONFIGS_OK`: the binding is exactly `{session: $SES, journal: $SRC}`, and the plugin session file has `runtime codex`, `sessionAddress $SES` and `mcpDb $SRC`. Exactly one binding file exists for `$SES`.
- **Abort if** `plugin-data` exists, the binding points anywhere else, or `shasum -c` reports any mismatch. (It fails closed: a non-zero exit stops the run.)

**Path safety before anything is created** (Agent). The intended destination and every ancestor that already exists must be real directories, not symlinks, and owned by the Owner:
```bash
assert_real_dirs /Users /Users/joseph /Users/joseph/.proofmeter /Users/joseph/.proofmeter/sessions \
  /Users/joseph/.proofmeter/plugin-sessions $L $L/run || exit 1
assert_real_files $SRC $SRC-wal $SRC-shm $BIND $PSESS || exit 1
test ! -e /Users/joseph/.proofmeter/plugin-data && test ! -L /Users/joseph/.proofmeter/plugin-data || { echo "ABORT: plugin-data exists"; exit 1; }
stat -f '%N %Su %Sp' /Users/joseph/.proofmeter > $M2/01-paths.txt
```

### Step 2: freeze (Owner), then verify (Agent)
1. Owner: quit Codex Desktop (including any Codex app-server it owns), any Codex CLI with a `proofmeter-codex` server, and any Owner Live session. Do not open a terminal that runs a launch script.
2. Agent:
   ```bash
   assert_quiet $M2/02 $SRC $SRC-wal $SRC-shm || exit $?
   ```
   - Only `pgrep` status 1 and `lsof` status 1, each with empty output and no diagnostics, count as "nothing running". A match aborts (exit 1). Any other status, or any diagnostic, is an incident (exit 2). Status and stderr are kept in `02-*.err`.
- **Abort if** any process is found or any file holder exists.

### Step 3: source hashes, before (Agent)
```bash
shasum -a 256 $SRC $SRC-wal $SRC-shm | sort -k2 > $M2/03-src-before.sha || exit 1
check_pinned $M2/03 m0 || exit $?                      # fresh manifest from PIN_M0_*
assert_real_dirs /Users/joseph/.proofmeter $L || exit 1
assert_real_files $SRC $SRC-wal $SRC-shm || exit 1
stat -f '%N|%z|%Sm|%Sp' $SRC $SRC-wal $SRC-shm > $M2/03-src-meta.txt || exit 1
test ! -e $SRC-journal || { echo "ABORT: rollback journal present"; exit 1; }
```
- **Abort if** any hash differs from the M0 baseline, or a `-journal` file exists. In that case, repeat M0 before going further.

### Step 4: create the destination folder (Owner), then gate (Agent)
Run each command on its own line. **Every command fails closed**: a non-zero exit stops the run before step 5. `mkdir` without `-p` fails if the folder already exists, which proves this run created it.
```bash
test ! -e $M2/04-dst-dir.txt || { echo "ABORT: evidence already exists"; exit 1; }   # fresh attempt folder; never delete
mkdir -m 700 /Users/joseph/.proofmeter/plugin-data || { echo "ABORT: mkdir plugin-data failed or already exists"; exit 1; }
mkdir -m 700 $DST_DIR                             || { echo "ABORT: mkdir $DST_DIR failed or already exists"; exit 1; }
```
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
# evidence first; PATHS_OK is written only if the evidence write itself succeeded
stat -f '%N %Sp %Su' /Users/joseph/.proofmeter/plugin-data $DST_DIR > $M2/04-dst-dir.txt || { echo "ABORT: evidence write failed"; exit 1; }
test -s $M2/04-dst-dir.txt || { echo "ABORT: evidence empty"; exit 1; }
echo PATHS_OK >> $M2/04-dst-dir.txt || { echo "ABORT: cannot record PATHS_OK"; exit 1; }
```
- Step 5 may start **only** when the last line of `04-dst-dir.txt` is exactly `PATHS_OK`: `test "$(tail -n 1 $M2/04-dst-dir.txt)" = PATHS_OK || exit 1`.
- **Abort if** either `mkdir` fails (including because the folder already existed), any check fails, or the evidence can't be written.

### Step 5: cold WAL-aware copy (Owner)
```bash
cp -p $SRC     $DST          # main
cp -p $SRC-wal $DST-wal      # WAL. Required: all 7 payments live only in the WAL.
# do NOT copy -shm: SQLite rebuilds the wal-index on first open
```

### Step 6: source hashes after, and copy integrity (Agent)
```bash
assert_quiet $M2/06 $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit $?
assert_real_dirs /Users/joseph/.proofmeter $L $DST_DIR || exit 1
assert_real_files $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit 1
shasum -a 256 $SRC $SRC-wal $SRC-shm | sort -k2 > $M2/06-src-after.sha || exit 1
cmp -s $M2/03-src-before.sha $M2/06-src-after.sha || { echo "ABORT: source changed during copy"; exit 1; }
check_pinned $M2/06 m0 || exit $?
test -f $DST-wal || { echo "ABORT: WAL not copied"; exit 1; }
same_bytes $SRC $DST || exit $?
same_bytes $SRC-wal $DST-wal || exit $?
assert_no_rollback_journal $SRC $DST || exit 1
shasum -a 256 $DST $DST-wal > $M2/06-dst-copy.sha || exit 1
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
   check_pinned $M2/07 tooling || exit $?                 # re-verify the tools right before using them
   node $AUD/m2-prep/inv-m2.mjs $S/n.sqlite > $M2/07-inv-dst.json || { echo "INCIDENT: inventory failed"; exit 2; }
   test -s $M2/07-inv-dst.json || { echo "INCIDENT: empty inventory"; exit 2; }
   check_pinned $M2/07p tooling || exit $?                # again, right before parity (parity.py + baseline)
   python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $M2/07-inv-dst.json > $M2/07-parity.txt
   PARITY_EXIT=$?
   echo "exit=$PARITY_EXIT" >> $M2/07-parity.txt
   test "$PARITY_EXIT" -eq 0 || { echo "ABORT: parity exit $PARITY_EXIT"; exit "$PARITY_EXIT"; }
   ```
2. Expected: every key and every table `MATCH`, then `CLASS=A`, `PARITY_PASS`, `exit=0`.
- **Abort if** integrity is not `ok`, any key is `DIFF`, there is any unresolved row or lease, or the script exits non-zero.

### Step 8: back up the configuration (Agent writes to `$M2` only)
```bash
test ! -e $M2/08-binding.before.json && test ! -e $M2/08-plugin-session.before.json || { echo "ABORT: backup exists"; exit 1; }
cp -p $BIND  $M2/08-binding.before.json        || { echo "ABORT: binding backup failed"; exit 1; }
cp -p $PSESS $M2/08-plugin-session.before.json || { echo "ABORT: plugin session backup failed"; exit 1; }
cmp -s $BIND  $M2/08-binding.before.json        || { echo "ABORT: binding backup differs"; exit 1; }
cmp -s $PSESS $M2/08-plugin-session.before.json || { echo "ABORT: plugin session backup differs"; exit 1; }
shasum -a 256 $M2/08-binding.before.json $M2/08-plugin-session.before.json > $M2/08-backups.sha || exit 1
shasum -a 256 -c $M2/08-backups.sha > /dev/null || exit 1
echo BACKUP_OK >> $M2/08-backups.sha || exit 1
```
- Step 10 may start **only** if `08-backups.sha` ends with `BACKUP_OK`. Without both verified backups, Scenario A rollback would be impossible, so the run stops.

### Step 9: path and realpath checks, final repeat (Agent)
This is the final repeat. The same checks ran before step 4 (step 1), and again immediately after `mkdir` (step 4), before the copy. **Every check aborts the run on failure.** None of them is a warning.
```bash
test "$(realpath $DST_DIR)" = /Users/joseph/.proofmeter/plugin-data/codex || { echo "ABORT: realpath $DST_DIR"; exit 1; }
for p in /Users /Users/joseph /Users/joseph/.proofmeter /Users/joseph/.proofmeter/plugin-data $DST_DIR; do
  test -L "$p" && { echo "ABORT: symlink $p"; exit 1; }
  test -d "$p" || { echo "ABORT: not a directory $p"; exit 1; }
done
for f in $DST $DST-wal; do
  test -L "$f" && { echo "ABORT: symlink $f"; exit 1; }
  test -f "$f" || { echo "ABORT: not a regular file $f"; exit 1; }
  test "$(stat -f '%l' "$f")" = 1 || { echo "ABORT: link count != 1 for $f"; exit 1; }
  test "$(realpath "$f")" = "$DST_DIR/$(basename "$f")" || { echo "ABORT: realpath $f"; exit 1; }
done
stat -f '%l %N' $DST $DST-wal > $M2/09-paths.txt || { echo "ABORT: evidence write failed"; exit 1; }
echo PATHS_FINAL_OK >> $M2/09-paths.txt || exit 1
```
- **Abort if** any of these: the realpath differs; any symlink or non-directory ancestor; the main or WAL file is not a regular file; a link count is not 1; the evidence can't be written.

### Step 10: cutover (Owner, a single edit window, no process running)
**Order matters.** The launch files are inert, because nothing runs them in M2, so they are installed **first**:
- If either launch target already exists, or the install fails, step 10 stops **before** the binding or the plugin session file is touched. There is no partial cutover.
- Only when 10.1 has fully succeeded are the binding (10.2) and the plugin session file (10.3) rewritten. Success means both files are written and `assert_launch` passes: the launcher hash equals the pinned template, paths, owner, modes and link counts are correct, the raw env file has no duplicates, and the effective `--dry-run` environment is exactly the required one.
- If 10.2 or 10.3 fails, the run stops and goes to the rollback **Rule 0**. Never leave it half-done without classifying.

1. Install the Owner Live per-run launch, **from the pinned template only**. The Owner does this during M2. Nothing is created during documentation preparation.
   - It consists of two files in `$L/run/`:
     - `codex-owner-live.sh` is a **byte-for-byte copy of the pinned template** (Appendix B; SHA-256 checked at step 1 and step 11). It has no settings of its own: it reads only the JSON file next to it, validates it, and builds the per-invocation `codex -c` overrides from it. **`~/.codex/config.toml` and global Codex configuration are never modified.**
     - `codex-owner-live.env.json` is the **only** place the settings live, as strict JSON with exactly these keys. No comments are possible, and no key can be overridden.
       ```json
       {"REPO":"/Users/joseph/workspaces/github/spatprca/proofmeter",
        "PROOFMETER_RUNTIME":"codex",
        "PROOFMETER_SESSION_ADDRESS":"0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F",
        "PROOFMETER_SIGNER":"keystore",
        "PROOFMETER_KEYSTORE_PATH":"/Users/joseph/.foundry/keystores/pm-codex",
        "PROOFMETER_KEYSTORE_PASSWORD_FILE":"/Users/joseph/.proofmeter/secrets/pm-codex.password",
        "PROOFMETER_PROVIDER_URL":"http://127.0.0.1:8402",
        "MCP_DB":"/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite",
        "OPS_DB":"/Users/joseph/.proofmeter/live/ops-aevum.sqlite",
        "PROOFMETER_DISAGREEMENT_DB":"/Users/joseph/.proofmeter/live/disagreements-codex.sqlite",
        "PROOFMETER_CAPABILITY":"owner_live"}
       ```
   - **Never overwrite.** Both target paths, symlinks included, must be absent. If either exists (from an earlier attempt or an existing Owner Live setup), stop. The Owner backs it up into `$M2` and removes it only under a separate decision, outside this procedure.
   - **No credentials.** The JSON holds the keystore **path** and the password-file **path** only.
   - **Live signing is not stored.** `PROOFMETER_ENABLE_LIVE_SIGNING` is added only when an approved run passes `--run --enable-live-signing 44005` on the command line.
   ```bash
   assert_real_dirs $L $L/run || exit 1
   for p in $L/run/codex-owner-live.sh $L/run/codex-owner-live.env.json; do
     test ! -e "$p" && test ! -L "$p" || { echo "ABORT: $p already exists; back it up and stop, never overwrite"; exit 1; }
   done
   ( set -C; umask 077; cat $AUD/m2-prep/codex-owner-live.sh > $L/run/codex-owner-live.sh ) || exit 1   # noclobber: fails if it exists
   chmod 700 $L/run/codex-owner-live.sh || exit 1
   # the Owner writes the env file with noclobber, pasting exactly the JSON above:
   ( set -C; umask 077; cat > $L/run/codex-owner-live.env.json ) || exit 1
   chmod 600 $L/run/codex-owner-live.env.json || exit 1
   ```
   - **Do not run `--run`.** Starting Codex belongs to a separately approved run, after M3. Only `--dry-run` (steps 10.1 and 11) is allowed in M2. It prints the effective environment and starts nothing.
   ```bash
   # launcher SHA-256 == pinned, real Owner-only paths, modes 700/600, link count 1,
   # raw env file without duplicate keys, and the launcher's own --dry-run == the exact required environment
   assert_launch $M2/10 || { echo "ABORT: launch verification failed; binding NOT changed"; exit 1; }
   ```

2. Only after step 10.1 succeeded: rewrite the **one** binding, keeping mode 0600:
   ```json
   {"session":"0xebe5ce4c139262cc6743cf0ed686744d9edac33f","journal":"/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite"}
   ```
3. Rewrite `$PSESS`, and optionally `chmod 600`:
   ```json
   {"runtime":"codex","sessionAddress":"0xebe5ce4c139262cc6743cf0ed686744d9edac33f","mcpDb":"/Users/joseph/.proofmeter/plugin-data/codex/mcp-codex.sqlite","opsDb":"/Users/joseph/.proofmeter/plugin-data/codex/ops-codex.sqlite"}
   ```

### Step 11: post-cutover verification, read-only (Agent)
Every check aborts with a non-zero exit. The evidence uses its own `11-*` names, so nothing from step 7 is overwritten.
```bash
assert_real_dirs /Users/joseph/.proofmeter /Users/joseph/.proofmeter/sessions /Users/joseph/.proofmeter/plugin-sessions $L $L/run $DST_DIR || exit 1
assert_real_files $SRC $SRC-wal $SRC-shm $DST $DST-wal $BIND $PSESS $LAUNCH $LAUNCH_ENV || exit 1
cp -p $BIND $M2/11-binding.after.json && cp -p $PSESS $M2/11-plugin-session.after.json || exit 1
# (a) exactly one binding, and binding == plugin mcpDb == NEWJ, session == SES
test "$(ls /Users/joseph/.proofmeter/sessions | grep -cx "$SES.json")" = 1 || { echo "ABORT: binding count"; exit 1; }
assert_configs "$NEWJ" > $M2/11-configs-check.txt || { cat $M2/11-configs-check.txt; exit 1; }
test "$(realpath "$(dirname "$NEWJ")")/$(basename "$NEWJ")" = "$NEWJ" || { echo "ABORT: journal path not canonical"; exit 1; }
# (b) Owner Live launch, second verification (first was step 10.1, before the binding changed)
assert_launch $M2/11 || exit $?
shasum -a 256 -c $M2/01-codex-config.sha > $M2/11-codex-config.check || { echo "ABORT: ~/.codex/config.toml changed"; exit 1; }
# (c) source still equals M0; nothing running; nothing holds O or N
check_pinned $M2/11 m0 || { echo "INCIDENT: source differs from M0 (or check failed)"; exit 2; }
assert_quiet $M2/11 $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit $?
assert_no_rollback_journal $SRC $DST || exit 1
# (d) parity rerun on a NEW scratch copy of N, with its own evidence names and the same enforced gate
S11=$(mktemp -d "${TMPDIR%/}/proofmeter-m2-s11-XXXXXX") || exit 2
cp -p $DST $S11/n.sqlite && cp -p $DST-wal $S11/n.sqlite-wal || { echo "INCIDENT: scratch copy failed"; exit 2; }
check_pinned $M2/11t tooling || exit $?
node $AUD/m2-prep/inv-m2.mjs $S11/n.sqlite > $M2/11-inv-dst.json || { echo "INCIDENT: inventory failed"; exit 2; }
test -s $M2/11-inv-dst.json || { echo "INCIDENT: empty inventory"; exit 2; }
check_pinned $M2/11p tooling || exit $?
python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $M2/11-inv-dst.json > $M2/11-parity.txt
PARITY_EXIT=$?
echo "exit=$PARITY_EXIT" >> $M2/11-parity.txt
test "$PARITY_EXIT" -eq 0 || { echo "ABORT: parity exit $PARITY_EXIT"; exit "$PARITY_EXIT"; }
echo STEP11_OK > $M2/11-ok.txt
```
- **If any check fails, stop. Start no process, then classify using the rollback table. Never roll back unclassified.**
  - **Source hash mismatch** (any of O's main, WAL or SHM differs from M0): **incident**, whatever N's parity says. O can no longer be treated as the untouched original. Do not rebind anything.
  - Configuration failure (the binding and `MCP_DB` disagree, a second binding exists, or the launch file is incomplete): Scenario A rollback is allowed **only if all three Scenario A conditions in the rollback table hold**.
  - Parity `CLASS=B` (exit 1): **Scenario B. Do not rebind to O**, even if the cause looks like a configuration error.
  - Parity `CLASS=INCIDENT` (exit 2), or N unreadable: **incident. Do not rebind anything.**

### Step 12: hand-off
- **SUPERSEDED / DO NOT EXECUTE.** The M3 pre-start gate that follows is the **historical** M2 hand-off block. Do not run it. Post-M2 plugin work is the reduced acceptance plan in [plugins/ACCEPTANCE.md](../plugins/ACCEPTANCE.md) §C (C1 approved build, C2 installed Desktop launch checkpoint, C3 Codex payment boundary, C4 provider-origin refusal, C5 Owner transactions), under separate Owner authorization. Rule 0 below is unchanged and remains the only rollback classifier.
- **Historical M3 pre-start gate (required before any `--run`; not part of M2).** M2 never executes `dist/main.js`, so this gate was written to prove build provenance and then re-verify the whole cutover **after the build and immediately before `--run`**, because time may have passed since M2. Every command fails closed. It is retained only as the procedure that was specified at M2 write-up time.
  ```bash
  M3=$AUD/m3/attempt-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -m 700 -p $AUD/m3 || exit 1
  mkdir -m 700 $M3 || { echo "ABORT: M3 evidence folder exists"; exit 1; }
  check_pinned $M3/00 tooling || exit $?   # fresh manifest from the PIN_* constants; M2 evidence is never trusted
  # (1) provenance: origin, clean worktree, approved HEAD containing 769b6d9
  test "$(git -C "$REPO" remote get-url origin)" = "https://github.com/egpivo/proofmeter.git" \
    || test "$(git -C "$REPO" remote get-url origin)" = "git@github.com:egpivo/proofmeter.git" || { echo "ABORT: origin"; exit 1; }
  test -z "$(git -C "$REPO" status --porcelain)" || { echo "ABORT: dirty worktree"; exit 1; }
  test "$(git -C "$REPO" rev-parse HEAD)" = "$M3_APPROVED_COMMIT" || { echo "ABORT: HEAD is not the M3-approved commit"; exit 1; }
  git -C "$REPO" merge-base --is-ancestor 769b6d9d538e66599c35edd49ed3968965817e34 HEAD || { echo "ABORT: HEAD lacks 769b6d9"; exit 1; }
  # (2) build from that commit, then require the worktree to still be clean
  ( cd "$REPO" && pnpm install --frozen-lockfile && pnpm -r build ) > $M3/02-build.log 2>&1 || { echo "ABORT: build failed"; exit 1; }
  test -z "$(git -C "$REPO" status --porcelain)" || { echo "ABORT: worktree dirty after build"; exit 1; }
  assert_real_files "$REPO/packages/mcp-server/dist/main.js" || exit 1
  { git -C "$REPO" rev-parse HEAD; shasum -a 256 "$REPO/packages/mcp-server/dist/main.js"; } > $M3/02-provenance.txt || exit 1
  # (3) AFTER the build, immediately before --run: re-verify the binding, plugin session file and launch
  assert_real_dirs /Users /Users/joseph /Users/joseph/.proofmeter /Users/joseph/.proofmeter/sessions \
    /Users/joseph/.proofmeter/plugin-sessions /Users/joseph/.proofmeter/plugin-data $DST_DIR || exit 1
  assert_real_dirs $L || exit 1
  assert_real_files $BIND $PSESS $DST $DST-wal $SRC $SRC-wal $SRC-shm || exit 1   # N main+WAL and O main+WAL+SHM
  assert_no_rollback_journal $DST $SRC || exit 1                 # a -journal would be missed by main+WAL copies
  check_pinned $M3/03o m0 || exit $?                             # O still equals M0 (pinned constants)
  assert_quiet $M3/03q $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit $?   # nothing holds O or N
  # journal integrity + full parity on a NEW scratch copy of N (main + WAL); production N is never opened or checkpointed
  S3=$(mktemp -d "${TMPDIR%/}/proofmeter-m3-XXXXXX") || exit 2
  cp -p $DST $S3/n.sqlite && cp -p $DST-wal $S3/n.sqlite-wal || { echo "INCIDENT: scratch copy failed"; exit 2; }
  same_bytes $DST $S3/n.sqlite || exit 2
  same_bytes $DST-wal $S3/n.sqlite-wal || exit 2
  check_pinned $M3/03t tooling || exit $?
  node $AUD/m2-prep/inv-m2.mjs $S3/n.sqlite > $M3/03-inv-n.json || { echo "INCIDENT: inventory failed"; exit 2; }
  test -s $M3/03-inv-n.json || { echo "INCIDENT: empty inventory"; exit 2; }
  check_pinned $M3/03p tooling || exit $?
  python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $M3/03-inv-n.json > $M3/03-parity.txt
  PARITY_EXIT=$?
  echo "exit=$PARITY_EXIT" >> $M3/03-parity.txt
  test "$PARITY_EXIT" -eq 0 || { echo "ABORT: parity exit $PARITY_EXIT; do not --run, go to rollback Rule 0"; exit "$PARITY_EXIT"; }
  test "$(ls /Users/joseph/.proofmeter/sessions | grep -cx "$SES.json")" = 1 || { echo "ABORT: binding count"; exit 1; }
  assert_configs "$NEWJ" > $M3/03-configs-check.txt || { cat $M3/03-configs-check.txt; exit 1; }
  assert_launch $M3/03 || exit $?
  shasum -a 256 -c $M2/01-codex-config.sha > $M3/03-codex-config.check || { echo "ABORT: ~/.codex/config.toml changed"; exit 1; }
  # (4) final window checks, immediately before M3_GATE_OK (nothing may have changed since the parity check)
  assert_real_dirs /Users /Users/joseph /Users/joseph/.proofmeter $L /Users/joseph/.proofmeter/plugin-data $DST_DIR || exit 1
  assert_real_files $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit 1   # identity: regular, no symlink, canonical, link count 1
  same_bytes $DST $S3/n.sqlite || exit 2                         # N main is still exactly the copy that passed parity
  same_bytes $DST-wal $S3/n.sqlite-wal || exit 2                 # N WAL likewise
  assert_no_rollback_journal $DST $SRC || exit 1                 # still no -journal
  check_pinned $M3/04o m0 || exit $?                             # O still equals M0
  assert_real_files $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit 1   # identity again after the content checks
  assert_quiet $M3/04q $SRC $SRC-wal $SRC-shm $DST $DST-wal || exit $?   # LAST check: nothing holds O or N
  echo M3_GATE_OK > $M3/04-gate.txt || exit 1
  ```
  - `--run` may start **only** if `$M3/04-gate.txt` contains `M3_GATE_OK`, and **no other command runs between this block and `--run`**. The final section (4) runs after all other checks, in this order:
    1. Path identity: real directories, and O and N are regular non-symlink files with canonical paths and link count 1. This means a symlink or hardlink to identical content can't pass.
    2. N's main and WAL are byte-identical to the scratch copy that passed parity.
    3. There is no `-journal`.
    4. O still equals M0.
    5. Path identity again.
    6. **Last of all, immediately before `M3_GATE_OK`:** `assert_quiet` on O and N.
  - `M3_APPROVED_COMMIT` is the full SHA named in the separate M3 approval.
  - The gate keeps all three Scenario A conditions true right up to `--run`: N has parity `CLASS=A`, O still matches the pinned M0 hashes (checked before and after the N copy), and nothing holds O or N. So if anything goes wrong after `--run`, the old journal is still a valid Scenario A target.
  - Before the first `--run`, nothing has written to N, so integrity `ok` and parity `CLASS=A` against `baseline-full.json` are required. Any other result means the journal changed or broke after M2. Do not start: classify with rollback Rule 0.
- M2 ends here, with no process started. Native startup and sandbox acceptance are **M3**, which needs a separate approval.
- Record `$M2/12-summary.md` with every step's result.

## Rollback (M1 closeout review §5)

**N** = `$DST` (new journal). **O** = `$SRC` (old journal). Baseline = `$AUD/m2-prep/baseline-full.json` (full rows, pinned in Appendix A).

**Rule 0: the objective test, always run first.** Run it in a shell where the helpers and fixed values are defined. Its evidence goes to a **new** folder; it never reuses an earlier scratch copy or `$S`.
```bash
R0=$AUD/m2/rollback-$(date -u +%Y%m%dT%H%M%SZ)
mkdir -m 700 $R0 || { echo "INCIDENT: cannot create rollback evidence folder"; exit 2; }
# 1. nothing may hold O or N
assert_quiet $R0/01 $SRC $SRC-wal $SRC-shm $DST $DST-wal; QUIET=$?
assert_real_dirs /Users/joseph/.proofmeter $L $DST_DIR && assert_real_files $SRC $SRC-wal $SRC-shm $DST $DST-wal || QUIET=2
echo "quiet=$QUIET" > $R0/01-quiet.txt || exit 2
# stop HERE if anything holds O or N, or any path check failed: never copy or classify in that state
if [ "$QUIET" -ne 0 ]; then echo "SCENARIO=HOLD quiet=$QUIET (stop holders / fix paths, then rerun Rule 0 in a NEW folder)" | tee $R0/05-class.txt; exit 2; fi
# 2. fresh cold copy of N's main + WAL (taken now, never an older snapshot)
RS=$(mktemp -d "${TMPDIR%/}/proofmeter-rollback-XXXXXX") || exit 2
test -f $DST && test -f $DST-wal || { echo "INCIDENT: N main or WAL missing"; exit 2; }
assert_no_rollback_journal $DST $SRC || { echo "SCENARIO=INCIDENT rollback journal present" | tee $R0/05-class.txt; exit 2; }
cp -p $DST $RS/n.sqlite && cp -p $DST-wal $RS/n.sqlite-wal || { echo "INCIDENT: scratch copy failed"; exit 2; }
same_bytes $DST $RS/n.sqlite || exit 2
same_bytes $DST-wal $RS/n.sqlite-wal || exit 2
# 3. inventory (failure or empty output = incident), then parity
check_pinned $R0/03t tooling || { echo "SCENARIO=INCIDENT tooling hashes" | tee $R0/05-class.txt; exit 2; }
node $AUD/m2-prep/inv-m2.mjs $RS/n.sqlite > $R0/03-inv-n.json || { echo "INCIDENT: inventory failed"; exit 2; }
test -s $R0/03-inv-n.json || { echo "INCIDENT: empty inventory"; exit 2; }
check_pinned $R0/03p tooling || { echo "SCENARIO=INCIDENT tooling hashes" | tee $R0/05-class.txt; exit 2; }
python3 -I $AUD/m2-prep/parity.py $AUD/m2-prep/baseline-full.json $R0/03-inv-n.json > $R0/03-parity.txt; PARITY=$?
echo "exit=$PARITY" >> $R0/03-parity.txt
# 4. O must still equal M0
check_pinned $R0/04 m0; SRC_RC=$?
echo "src_rc=$SRC_RC" >> $R0/04-src-vs-m0.txt
# 5. classification (the only place a rollback decision is made)
if   [ "$QUIET" -eq 0 ] && [ "$PARITY" -eq 0 ] && [ "$SRC_RC" -eq 0 ]; then echo "SCENARIO=A" | tee $R0/05-class.txt
elif [ "$PARITY" -eq 1 ] && [ "$SRC_RC" -eq 0 ] && [ "$QUIET" -eq 0 ]; then echo "SCENARIO=B" | tee $R0/05-class.txt
else echo "SCENARIO=INCIDENT quiet=$QUIET parity=$PARITY src=$SRC_RC" | tee $R0/05-class.txt; fi
```
- Never use N's file hashes to decide. An Owner Live startup changes the WAL even when no payment is made, so only logical parity counts.
- If `QUIET` isn't 0, Rule 0 stops **before** copying N and records `SCENARIO=HOLD`. Stop the holders or fix the paths, then run Rule 0 again in a new folder. Nothing is ever copied or classified while a file is open or a path check fails.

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
| 2 | `plugin-data` already exists; the binding or plugin session file doesn't name exactly `$SRC` for `$SES`; or there isn't exactly one binding | 1, 4 |
| 3 | Any process or file holder for the source or N, or a `pgrep`/`lsof` status or diagnostic that can't be interpreted (incident) | 2, 6, 11, rollback |
| 4 | A source hash differs from M0, or a `-journal` file exists. After cutover this is an **incident**: no rollback to O. | 3, 6, 11, rollback |
| 5 | The WAL-aware copy is not established (WAL missing, or hash mismatch) | 6 |
| 6 | Integrity not `ok` | 7 |
| 7 | Any full-row mismatch with `baseline-full.json` (any column, schema or table) | 7, 11 |
| 8 | Unresolved payment or active lease | 7, 11 |
| 9 | Symlink or non-directory ancestor, wrong owner or mode, wrong realpath, non-empty destination, or link count > 1 (checked before step 4, immediately after `mkdir` before the copy, and again at step 9) | 1, 4, 9 |
| 10 | The binding, plugin `mcpDb` and Owner Live `MCP_DB` disagree, or a second binding exists | 11 |
| 11 | The Owner Live launch is missing any of the four fixed values | 11 |
| 12 | Helper script SHA-256 differs from the pinned `PIN_*` constants (never from an evidence file) | 1, M3 gate |
| 13 | `~/.codex/config.toml` changed; the launcher isn't the pinned template; the launcher or env file has the wrong mode, owner or link count; or the launcher's **effective** `--dry-run` environment differs in any key or value (including any extra key, such as live signing) | 1, 11 |
| 15 | Any evidence file can't be created, already exists, or a command status wasn't recorded (incident) | all |
| 19 | Duplicate JSON key anywhere in a parity input (incident) | 7, 11, rollback |
| 20 | A launch target exists, or the launch install or `assert_launch` fails at 10.1 (launcher hash, paths, owner, modes, link count, raw env or effective environment). The binding is then **not** touched. | 10 |
| 21 | At the M3 pre-start gate: wrong origin, dirty worktree (before or after the build), HEAD not the M3-approved commit, build failure, or (after the build) any of: real-path checks including `/Users/joseph` and `$DST-wal`, `assert_quiet` on N, scratch-copy integrity and parity (`CLASS=A` required), the binding count, `assert_configs "$NEWJ"`, `assert_launch`, the `config.toml` hash, or the tooling hashes | M3 gate |
| 23 | A SQLite `-journal` file next to O or N | 3, 6, 11, rollback, M3 gate |
| 24 | Any byte comparison (`cmp`) or hash check errors, rather than just differing (incident) | 6, 7, 11, rollback, M3 gate |
| 22 | A directory other than `/Users` is not owned by the Owner (root ownership is accepted only for `/Users`) | 1, 3, 6, 9, 10, 11, rollback, M3 gate |
| 16 | A symlinked or non-canonical ancestor (including `$L` and `$L/run`), a directory that is group/other-writable or not owned as required by row 22, or a source, destination, binding or launch file that isn't a regular non-symlink file with link count 1 | 1, 3, 6, 11, rollback |
| 17 | A launcher or env-file target already exists before step 10 | 10 |
| 18 | Wrong origin, dirty worktree, or HEAD not the Owner-approved commit containing `769b6d9` | 1 |
| 14 | A configuration backup is missing, differs from the original, or `BACKUP_OK` wasn't recorded | 8 |

M2 contains no payment, recovery, revoke or Owner chain transaction.

## Appendix A: parity tooling (verbatim and pinned)

| File | SHA-256 |
|---|---|
| `inv-m2.mjs` | `33975aaa79a2b6eeb4511b50ee8513a63d1fd87efa79bde39da92d4c9e010521` |
| `parity.py` | `f5542f395f05d868bc239dd5af0560940e238786f8c40eb1e683cf48939e1e31` |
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

S, I, SN = "str", "int", "str|null"
# exact field set and type of every derived check produced by inv-m2.mjs
DERIVED = {
    "integrity": {"integrity_check": S},
    "statesBySession": {"session": S, "runtime": S, "state": S, "c": I},
    "unresolved": {"request_id": S, "state": S},
    "preSign": {"request_id": S, "state": S},
    "leases": {"session": S, "owner": S, "pid": I, "acquired_at_ms": I, "expires_at_ms": I},
    "orphanAttempts": {"request_id": S, "attempt": I},
    "attemptMismatch": {"request_id": S},
    "orphanTransitions": {"request_id": S, "c": I},
    "lastTransitionVsState": {"request_id": S, "state": S, "last": SN},
    "orphanAudits": {"request_id": S},
    "auditMismatch": {"request_id": S},
    "deliveredWithoutAudit": {"request_id": S},
    "otherSessions": {"session": S},
}
LIST_KEYS = list(DERIVED) + ["schema"]

def typed(v, kind):
    if kind == S:
        return isinstance(v, str)
    if kind == I:
        return isinstance(v, int) and not isinstance(v, bool)
    if kind == SN:
        return v is None or isinstance(v, str)
    return False

SCHEMA_KEYS = {"type", "name", "tbl_name", "sql"}

def validate(d, path):
    """Full structural validation. Any deviation is an incident (exit 2), never a Scenario B."""
    if not isinstance(d, dict) or not REQUIRED.issubset(d):
        incident(f"missing inventory keys in {path}")
    for k in LIST_KEYS:
        v = d[k]
        if not isinstance(v, list) or not all(isinstance(r, dict) for r in v):
            incident(f"{k} is not a list of objects in {path}")
    for k, spec in DERIVED.items():
        for r in d[k]:
            if set(r) != set(spec) or not all(typed(r[f], kind) for f, kind in spec.items()):
                incident(f"malformed {k} entry in {path}")
    if len(d["integrity"]) < 1:
        incident(f"empty integrity in {path}")
    if not d["schema"] or not all(set(r) == SCHEMA_KEYS and all(isinstance(r[x], str) for x in ("type", "name", "tbl_name"))
                                  and (r["sql"] is None or isinstance(r["sql"], str)) for r in d["schema"]):
        incident(f"malformed schema in {path}")
    t = d["tables"]
    if not isinstance(t, dict) or not TABLES.issubset(t):
        incident(f"missing tables in {path}")
    schema_tables = {r["name"] for r in d["schema"] if r["type"] == "table"}
    if set(t) != schema_tables:
        incident(f"tables do not match schema in {path}")
    c = d["counts"]
    if not isinstance(c, dict) or set(c) != set(t):
        incident(f"malformed counts in {path}")
    for name, tab in t.items():
        if not isinstance(tab, dict) or set(tab) != {"columns", "rows"}:
            incident(f"malformed table {name} in {path}")
        cols, rows = tab["columns"], tab["rows"]
        if not isinstance(cols, list) or not cols or not all(isinstance(x, str) for x in cols) or len(set(cols)) != len(cols):
            incident(f"malformed columns for {name} in {path}")
        if not isinstance(rows, list) or not all(isinstance(r, dict) and list(r) == cols for r in rows):
            incident(f"rows of {name} do not match its columns in {path}")
        if not isinstance(c[name], int) or isinstance(c[name], bool) or c[name] != len(rows):
            incident(f"count for {name} does not match its rows in {path}")
    return d

class DuplicateKey(ValueError):
    pass

def reject_duplicates(pairs):
    """object_pairs_hook: json calls it for every object at every depth; any repeated key is an incident."""
    seen = set()
    for k, _ in pairs:
        if k in seen:
            raise DuplicateKey(repr(k))
        seen.add(k)
    return dict(pairs)

def load(path):
    try:
        with open(path) as fh:
            text = fh.read()
    except Exception as e:
        incident(f"cannot read {path}: {type(e).__name__}")
    if not text.strip():
        incident(f"empty inventory {path}")
    try:
        d = json.loads(text, object_pairs_hook=reject_duplicates)   # applies to EVERY nested object
    except DuplicateKey as e:
        incident(f"duplicate JSON key {e} in {path}")
    except Exception:
        incident(f"malformed JSON {path}")
    return validate(d, path)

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

## Appendix B: Owner Live launcher template (pinned)

| File | SHA-256 |
|---|---|
| `codex-owner-live.sh` | `da99c325f47f5521e69e24aa70d253fe0f03c71a2526162543d29d8626166136` |

**Design**
- The launcher holds no settings. All values come from `codex-owner-live.env.json`, which must have exactly the 11 keys from step 10.3. Every value must match `[A-Za-z0-9_./:@-]+`, so there are no quotes, spaces or shell metacharacters.
- `--dry-run` prints the effective repo and MCP environment as JSON, which step 11 checks, and starts nothing.
- `--run` passes the environment only as per-invocation `codex -c` overrides.
- Live signing is added only with `--run --enable-live-signing 44005`, and is never stored. The CLI accepts exactly three forms: `--dry-run`, `--run`, and `--run --enable-live-signing 44005`. Anything else, including `--dry-run --enable-live-signing` or trailing arguments, exits 2.
- Duplicate JSON keys are rejected (`object_pairs_hook`), so a hidden earlier duplicate can't carry a value past validation.
- An invalid env file exits 2 before anything starts.

**Tested in scratch:**
- A valid env file → dry-run prints exactly those values, rc 0.
- With `--enable-live-signing 44005` → `PROOFMETER_ENABLE_LIVE_SIGNING` appears only in that invocation.
- A malformed env file → rc 2.
- A duplicate `MCP_DB` key whose first value is a 64-hex string → rc 2.
- `--dry-run --enable-live-signing 44005`, `--run --enable-live-signing 1`, `--run extra` and no arguments → rc 2 each.

```bash
#!/bin/bash
# ProofMeter Owner Live launcher for Codex (pinned template; see M2 run sheet Appendix B).
# Reads ONLY codex-owner-live.env.json next to this file. Contains no secrets and no settings of its own.
# Usage (exactly one of):
#   codex-owner-live.sh --dry-run                               print the effective MCP env as JSON; start nothing
#   codex-owner-live.sh --run                                   start Codex (live signing OFF)
#   codex-owner-live.sh --run --enable-live-signing 44005       start Codex with live signing for this invocation only
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd -P)"
CFG="$HERE/codex-owner-live.env.json"
LIVE=""
case "$#:${1:-}:${2:-}:${3:-}" in
  "1:--dry-run::") MODE=--dry-run ;;
  "1:--run::") MODE=--run ;;
  "3:--run:--enable-live-signing:44005") MODE=--run; LIVE=44005 ;;
  *) echo "usage: --dry-run | --run [--enable-live-signing 44005]" >&2; exit 2 ;;
esac
ENV_TOML="$(python3 -I - "$CFG" "$LIVE" "$MODE" <<'PY'
import json, re, sys
cfg, live, mode = sys.argv[1:4]
def no_dupes(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate key")
    return dict(pairs)
try:
    d = json.load(open(cfg), object_pairs_hook=no_dupes)
except Exception:
    print("invalid env file", file=sys.stderr); sys.exit(2)
KEYS = {"REPO", "PROOFMETER_RUNTIME", "PROOFMETER_SESSION_ADDRESS", "PROOFMETER_SIGNER", "PROOFMETER_KEYSTORE_PATH",
        "PROOFMETER_KEYSTORE_PASSWORD_FILE", "PROOFMETER_PROVIDER_URL", "MCP_DB", "OPS_DB",
        "PROOFMETER_DISAGREEMENT_DB", "PROOFMETER_CAPABILITY"}
if not isinstance(d, dict) or set(d) != KEYS or not all(isinstance(v, str) and v and re.fullmatch(r'[A-Za-z0-9_./:@-]+', v) for v in d.values()):
    print("invalid env file", file=sys.stderr); sys.exit(2)
env = {k: v for k, v in d.items() if k != "REPO"}
if mode == "--dry-run":
    print(json.dumps({"repo": d["REPO"], "env": env}, sort_keys=True)); sys.exit(0)
if live:
    env["PROOFMETER_ENABLE_LIVE_SIGNING"] = live
print(d["REPO"]); print("{" + ",".join(f'{k}="{v}"' for k, v in sorted(env.items())) + "}")
PY
)"
if [ "$MODE" = --dry-run ]; then printf '%s\n' "$ENV_TOML"; exit 0; fi
REPO="$(printf '%s\n' "$ENV_TOML" | sed -n 1p)"; ENVMAP="$(printf '%s\n' "$ENV_TOML" | sed -n 2p)"
exec codex -c 'mcp_servers.proofmeter-codex.command="node"' \
  -c "mcp_servers.proofmeter-codex.args=[\"$REPO/packages/mcp-server/dist/main.js\"]" \
  -c "mcp_servers.proofmeter-codex.env=$ENVMAP"
```
