# Known limitations

These are deliberately out of scope for the hackathon submission (2026-12-10). Each one is **post-hackathon hardening**. None of them is implemented, and none of them is on the critical path.

## Post-hackathon hardening

| # | Item | Current state | Why deferred |
|---|---|---|---|
| L1 | **WAL/SHM forensic handling (G1).** Rule 0 in the [M2 run sheet](CODEX_MIGRATION_M2_RUN_SHEET.md) requires N's main **and** `-wal`. After a clean SQLite shutdown, the WAL may be checkpointed into the main file and deleted, so Rule 0 fail-closes with "N main or WAL missing". Planned post-hackathon fix: the main file is mandatory, the WAL is optional (copied and verified when present), `-shm` is never authoritative, and `-journal` stays forbidden. | Rule 0 is **unchanged**. If Rule 0 encounters a missing WAL: **stop**; **preserve the fail-closed result**; **do not** manually override or infer Scenario A; **do not** classify from hashes or from a later parity run taken after changing Rule 0. WAL-optional handling is deferred to post-hackathon hardening. | Affects only the rollback tooling, not payments |
| L2 | **`fs_usage` filesystem isolation proof.** Tracing the native Codex MCP process to show its writes remain within the documented plugin-data scope. | Claude Plugin remains `plugin_readonly`. Codex Plugin uses `plugin_session` and writes its existing journal plus telemetry/ledger under `~/.proofmeter/plugin-data/codex/`; path checks constrain those stores, but no syscall trace has been run. | Needs `sudo` tracing and Owner time; not required for the hackathon demo |
| L3 | **Per-gate evidence folders** for Codex runtime acceptance (the earlier three-gate A/B/C proposal). | Replaced by the one-page plugin checklist in [plugins/ACCEPTANCE §C](../plugins/ACCEPTANCE.md). | Process overhead without demo value |
| L4 | **Harness² integration** ([ROADMAP backlog](ROADMAP.md)). | Deferred, Low priority. Not installed. | Not required for the submission |
| L5 | **Old journal retirement.** `~/.proofmeter/live/mcp-codex-aevum.sqlite` (+ `-wal`, `-shm`) is kept unchanged as the Scenario A rollback reference. | Not `chmod 0400`, not archived, not deleted. | Must stay available as the rollback target |

## Observations (not defects)

- `~/.proofmeter/ops.sqlite` (+ `-wal`, `-shm`), dated 2026-11-28, is of unknown origin. It is probably the default relative `OPS_DB` from an older plugin build run from `$HOME`. It is **not** a payment journal, and it has been left untouched.
- The previous proposals for a separate Owner Live Codex CLI home (B3) and a Gate B keystore authorization (B4) are **not** hackathon requirements, and they have not been implemented.
