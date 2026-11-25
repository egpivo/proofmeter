# Compatibility Impact (M2): known limitations

This file lists what M2 deliberately does not establish, and which milestone closes each gap. In every case the engine fails closed: the result is UNKNOWN, operator_review or block, never PASS or allow.

## 1. Base and candidate evidence come from one source tree

**What happens.** `analyzeImpact` takes a single `readSource`, and the CLI passes the candidate's working tree. The base manifest's evidence (`file` and `symbol` pointers) is therefore checked against the candidate's source, not against the base commit's.

**Consequences**
- If the candidate deleted a symbol the base cites, the base is invalid input. The report has `ok: false` and the CLI exits with code 3, so this fails closed.
- If a base symbol still exists in the candidate but moved, or now means something else, it is not detected. M2 assumes the base declarations were true at the base commit. The `compat:validate` check on each commit is what supports that assumption.

**How the report shows it.** `provenance.evidenceTree` is `{ "base": "candidate", "candidate": "candidate" }` whenever evidence was checked, and `null` when it wasn't (`evidenceChecked: false`).

**How M3 (Replay) resolves it**
- The base gets a commit of its own (`--base-commit`).
- Its evidence is read from that commit's tree (`git show <baseCommit>:<file>`).
- The report records `evidenceTree.base: "<baseCommit>"`.
- The base digest is bound to that commit, the same way execution records are bound to the candidate commit today.

## 2. Self-asserted declarations are not verified

M2 compares declarations; it doesn't observe behaviour. Each case below stays UNKNOWN until Replay checks it:
- **A dropped prerequisite.** When an effect stops listing an interface as a prerequisite, the result is `prerequisite_removed`: UNKNOWN, plus any verdict this change produces on that interface.
- **Execution records and round-trip observations.** These give `execution_unverified`, `round_trip_unverified` and `conformance_unverified`.
- **`safeHandling`.** It is never PASS.
- **A finality downgrade.** When the candidate reclassifies an effect from `external_irreversible` to `local`, the result is `finality_downgrade_unverified`. The effect is still evaluated as `external_irreversible` (`effectiveFinality`), so the review level stays at least operator_review. Only Replay can show that the external behaviour actually changed.
- **Undeclared field supply at a rejecting consumer.** If a consumer rejects unknown fields and an emitter omits `fieldsSupplied`, a field no declared emitter supplies is UNKNOWN (`rejected_field_supply_unknown`), never treated as absent.

## 3. Removal policy

When an effect is in the base but not in the candidate, it is evaluated by its base finality:

| Removed effect | Decision | Rule |
|---|---|---|
| `external_irreversible` | operator_review | 7 |
| `local` | allow_with_notice | 8 |

- **Removed component.** All of its effects count as removed, so the same rules apply. Its emits, consumes and derives edges are diffed as removals, so the consumers they reach are evaluated as usual.
- **A component with no effects** adds no effect-level decision of its own. It shows up only in `changes`, plus whatever its removed edges reach.
- **An effect still referenced elsewhere.** If a remaining effect lists the removed one as `compensatedBy`, the candidate is invalid input (block).
