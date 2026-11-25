import { z } from "zod";
import {
  type Manifest,
  type ManifestBoundary,
  type ManifestComponent,
  type ManifestEffect,
  ManifestSchema,
} from "./schema.js";
import {
  type ManifestIssue,
  rangeAccepts,
  type ValidateOptions,
  validateManifest,
  WARNING_CONSEQUENCE,
  type WarningCode,
} from "./validate.js";

/**
 * Impact (M2) for Compatibility Design v1 rev 5.
 *
 * A change is the difference between a base manifest and a candidate manifest. The engine finds the
 * interfaces the change reaches, traces each changed field through the declared boundaries, evaluates
 * every (component, role, interface) edge separately, and gives each reached effect a deployment
 * decision by the rev 5 rules. Nothing is inferred: whatever the declarations cannot establish is
 * UNKNOWN, never PASS. Effects the change does not reach are not evaluated.
 */

export const IMPACT_FORMAT = "proofmeter.impact/v1" as const;

export type Verdict = "PASS" | "FAIL" | "UNKNOWN";
export type Decision = "block" | "operator_review" | "allow_with_notice" | "allow";
/** Rev 5 §1 per-effect rules, in the order they are checked. */
export type Rule = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export const RULES: Record<Rule, { decision: Decision; text: string }> = {
  1: { decision: "block", text: "a FAIL on a prerequisite" },
  2: { decision: "block", text: "an open required migration on a field the effect uses" },
  3: { decision: "operator_review", text: "an UNKNOWN on a prerequisite, finality external_irreversible" },
  4: { decision: "allow_with_notice", text: "an UNKNOWN on a prerequisite, finality local" },
  5: { decision: "allow_with_notice", text: "a first_loss or projection_dropped field on the effect's path" },
  6: { decision: "allow", text: "otherwise" },
  // removal policy (M2): an effect the candidate no longer declares is evaluated on its base finality
  7: { decision: "operator_review", text: "a removed effect, finality external_irreversible" },
  8: { decision: "allow_with_notice", text: "a removed effect, finality local" },
};
const RANK: Record<Decision, number> = { allow: 0, allow_with_notice: 1, operator_review: 2, block: 3 };

/**
 * Candidate validation errors that are compatibility findings, not malformed input: the engine
 * evaluates them itself (as FAIL verdicts or open migrations). Any other error makes the input invalid.
 */
export const COMPAT_ERROR_CODES = new Set([
  "required_field_not_supplied",
  "version_mismatch",
  "range_excludes_version",
  "field_not_available",
  "migration_not_declared",
  "null_for_historical_not_permitted",
]);

export interface Reason {
  code: string;
  at: string;
  message: string;
  /** The M1 warning this UNKNOWN comes from, if any. */
  warning?: WarningCode;
}

export type Loss = { status: "first_loss" | "projection_dropped"; at: string };
export type FieldStatus =
  | { status: "preserved" }
  | Loss
  | { status: "unavailable_upstream"; origin: Loss }
  | { status: "not_supplied" };

export interface FieldStep {
  /** "emit" or a boundary id. */
  step: string;
  status: FieldStatus;
  label: string;
}

export interface Disposition {
  field: string;
  /** Emitter whose records this disposition follows (each emitter is evaluated separately). */
  emitter: string;
  /** Emitter rows: the first loss on the full path, or preserved. Consumer rows: status at the end of its path. */
  status: FieldStatus;
  label: string;
  path: FieldStep[];
}

export interface PartyRow {
  component: string;
  role: "emits" | "consumes";
  interface: string;
  /** False for consumers of a derived interface the changed fields do not reach. */
  reached: boolean;
  verdict: Verdict;
  reasons: Reason[];
  dispositions: Disposition[];
  evidence: Manifest["components"][number]["evidence"];
}

export interface MigrationRow {
  interface: string;
  field: string;
  requirement: "none" | "optional" | "required";
  status: "not_needed" | "not_declared" | "open" | "complete";
  migration?: string;
  /** Components using the field (whose effects rule 2 applies to). */
  users: string[];
  reasons: Reason[];
}

export interface EffectRow {
  effect: string;
  component: string;
  kind: ManifestEffect["kind"];
  recovery: ManifestEffect["recovery"];
  finality: ManifestEffect["finality"];
  compensationScope?: ManifestEffect["compensationScope"];
  compensatedBy?: string;
  limits?: string[];
  /**
   * Reached prerequisites and the component's verdict on each. An entry whose roles include "removed" is
   * a prerequisite the base declared and the candidate dropped: never PASS (UNKNOWN, or the verdict of
   * this change on the component's edges for it).
   */
  prerequisites: Array<{ interface: string; verdict: Verdict; roles: string[] }>;
  /**
   * Finality the rules were applied with. A candidate that reclassifies a base external_irreversible effect
   * as local is still evaluated as external_irreversible: its own declaration cannot lower the review level.
   */
  effectiveFinality: ManifestEffect["finality"];
  decision: Decision;
  rule: Rule;
  reasons: Reason[];
  evidence: ManifestEffect["evidence"];
}

export interface AffectedInterface {
  interface: string;
  /** Changed fields, or "*" when the change cannot be attributed to named fields. */
  fields: string[] | "*";
  causes: string[];
}

export interface Provenance {
  /** SHA-256 of canonicalManifest of the base and candidate; null if they do not parse or no digest was given. */
  baseDigest: string | null;
  candidateDigest: string | null;
  /** Evaluated commit, resolved to a full SHA when a resolver is given; null if none was given. */
  commit: string | null;
  /** False when no readSource was given: evidence was not checked and every evaluation is UNKNOWN. */
  evidenceChecked: boolean;
  /**
   * Source tree each manifest's evidence was checked against; null when not checked. M2 limitation: there
   * is one `readSource`, the candidate's tree, so base evidence is checked against the candidate's source,
   * not the base commit's. A base symbol the candidate deleted makes the base invalid input (fails closed);
   * a base symbol that still exists but moved or changed meaning is not detected. M3 (Replay) resolves this
   * by checking the base against the base commit's own tree (`git show <baseCommit>:<file>`) and recording
   * `base: "<baseCommit>"`.
   */
  evidenceTree: { base: "candidate"; candidate: "candidate" } | null;
  /** Execution records bound to this commit and candidate, and those that were stale. */
  executions: { bound: string[]; stale: string[] };
}

export interface ImpactReport {
  format: typeof IMPACT_FORMAT;
  ok: boolean;
  /** Input errors (base invalid, or candidate errors that are not compatibility findings). */
  inputErrors: ManifestIssue[];
  changes: string[];
  affectedInterfaces: AffectedInterface[];
  boundaries: Array<{
    boundary: string;
    interface: string;
    field: string;
    status: FieldStatus;
    label: string;
  }>;
  parties: PartyRow[];
  migrations: MigrationRow[];
  effects: EffectRow[];
  /** Effects present in the candidate that the change does not reach; not evaluated. */
  unreachedEffects: string[];
  /**
   * Effects declared in the base and absent from the candidate (also every effect of a removed component).
   * Removal policy: an external_irreversible effect that stops is a change counterparties observe and needs
   * operator review (rule 7); a local one is allowed with notice (rule 8). Both count toward the release.
   */
  removedEffects: Array<{
    effect: string;
    finality: ManifestEffect["finality"];
    decision: Decision;
    rule: Rule;
    componentRemoved: boolean;
  }>;
  /** What was evaluated, so a stored report can be audited and reproduced. */
  provenance: Provenance;
  unknowns: Array<Reason & { consequence?: string; affects: string[] }>;
  release: { decision: Decision; causes: Array<{ effect: string; rule: Rule }> };
}

// ---------------------------------------------------------------- helpers

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}
const same = (a: unknown, b: unknown) => canon(a) === canon(b);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function statusLabel(s: FieldStatus): string {
  switch (s.status) {
    case "preserved":
    case "not_supplied":
      return s.status;
    case "first_loss":
    case "projection_dropped":
      return `${s.status}@${s.at}`;
    case "unavailable_upstream":
      return `unavailable_upstream(${s.origin.status}@${s.origin.at})`;
  }
}
const isLoss = (s: FieldStatus) =>
  s.status === "first_loss" || s.status === "projection_dropped" || s.status === "unavailable_upstream";
const worst = (vs: Verdict[]): Verdict =>
  vs.includes("FAIL") ? "FAIL" : vs.includes("UNKNOWN") ? "UNKNOWN" : "PASS";
const verdictOf = (rs: Reason[], fails: Set<string>): Verdict =>
  worst(rs.map((r) => (fails.has(r.code) ? "FAIL" : "UNKNOWN")));

const FAIL_CODES = new Set([
  "version_mismatch",
  "range_excludes_version",
  "required_field_not_supplied",
  "field_unavailable",
  "field_not_supplied",
  "field_removed",
  "field_not_available",
  "semantic_mismatch",
  "enum_rejected",
  "constraint_widened",
  "unknown_field_rejected",
  "no_emitter",
]);

/** Boundaries on an interface, in order from the first after emission. */
function chainOf(m: Manifest, iface: string): ManifestBoundary[] {
  const on = m.boundaries.filter((b) => b.interface === iface);
  const out: ManifestBoundary[] = [];
  let cur = on.find((b) => b.after === null);
  while (cur && !out.includes(cur)) {
    out.push(cur);
    const id: string = cur.id;
    cur = on.find((b) => b.after === id);
  }
  return out;
}

/** The status of a supplied field after each boundary of the chain (rev 4 §1). */
function fieldPath(chain: ManifestBoundary[], field: string): FieldStep[] {
  const steps: FieldStep[] = [{ step: "emit", status: { status: "preserved" }, label: "preserved" }];
  let lost: Loss | undefined;
  for (const b of chain) {
    let s: FieldStatus;
    if (lost) s = { status: "unavailable_upstream", origin: lost };
    else if (b.preserves.includes(field)) s = { status: "preserved" };
    else {
      lost = { status: b.kind === "projection" ? "projection_dropped" : "first_loss", at: b.id };
      s = lost;
    }
    steps.push({ step: b.id, status: s, label: statusLabel(s) });
  }
  return steps;
}
/** The last step of a path (paths always start with the emit step). */
const lastStep = (path: FieldStep[]): FieldStep => path[path.length - 1] as FieldStep;
/** Path up to and including boundary `end` (undefined = the emitted form only). */
const upTo = (path: FieldStep[], end: string | undefined) =>
  end === undefined ? path.slice(0, 1) : path.slice(0, path.findIndex((s) => s.step === end) + 1);

// ---------------------------------------------------------------- engine

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** What an execution was run against: the evaluated commit and the candidate manifest digest. */
const Subject = z.strictObject({ commit: z.string().regex(/^[0-9a-f]{7,40}$/), candidateDigest: sha256 });

/**
 * Observed executions, kept outside the manifest (an execution observes a candidate, so it cannot be part
 * of it). A declaration in the manifest proves only that code exists; completion and semantic PASS need a
 * matching record bound to the evaluated commit and candidate digest. Anything else is stale.
 */
export const ExecutionRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("backfill"),
    migration: z.string().min(1),
    subject: Subject,
    /** Historical dataset or snapshot the backfill ran over. */
    dataset: z.strictObject({ id: z.string().min(1), snapshotSha256: sha256 }),
    rows: z.strictObject({ processed: z.number().int().min(0), failed: z.number().int().min(0) }),
    outcome: z.enum(["succeeded", "failed", "partial"]),
    /** Digest of the raw execution log or report. */
    evidenceSha256: sha256,
  }),
  z.strictObject({
    kind: z.literal("conformance"),
    consumer: z.string().min(1),
    interface: z.string().min(1),
    field: z.string().min(1),
    /** Test file and name; must match the safeHandling test evidence. */
    test: z.strictObject({ file: z.string().min(1), name: z.string().min(1) }),
    subject: Subject,
    outcome: z.enum(["passed", "failed"]),
    /** One assertion per enum value exercised. */
    assertions: z.array(z.strictObject({ value: z.string(), passed: z.boolean() })).min(1),
    evidenceSha256: sha256,
  }),
]);
export type ExecutionRecord = z.infer<typeof ExecutionRecordSchema>;

/**
 * Canonical JSON of the validated manifest (schema defaults applied, keys sorted), so equivalent documents
 * that differ only in written-out defaults serialize identically. Input that does not parse is serialized
 * as given. The manifest digest is SHA-256 of this string; hashing is injected (`ImpactOptions.digest`,
 * Node implementation in `@proofmeter/shared/node`) so this entry point stays free of Node built-ins.
 */
export function canonicalManifest(manifest: unknown): string {
  const parsed = ManifestSchema.safeParse(manifest);
  return canon(parsed.success ? parsed.data : manifest);
}

export interface ImpactOptions extends ValidateOptions {
  /** Commit being evaluated; without it no execution record can be current. */
  commit?: string;
  /**
   * Resolves a (short) SHA to the full commit SHA, or undefined if unknown or ambiguous (the CLI uses
   * git). With a resolver, the evaluated commit and every record's commit are compared as full SHAs and
   * an unresolvable evaluated commit is invalid input; without one, commits are compared as given.
   */
  resolveCommit?: (sha: string) => string | undefined;
  /**
   * SHA-256 (lowercase hex) of a canonical manifest string. Without it the report carries no digests and
   * no execution record can be bound to the candidate.
   */
  digest?: (canonical: string) => string;
  executions?: unknown[];
}

/**
 * Computes the impact of changing `base` into `candidate`. Both are validated first; evidence is checked
 * against `readSource` (the candidate's source tree) when given, otherwise every evaluation is UNKNOWN.
 */
export function analyzeImpact(base: unknown, candidate: unknown, opts: ImpactOptions = {}): ImpactReport {
  const bv = validateManifest(base, opts);
  const cv = validateManifest(candidate, opts);
  /**
   * A consumer still using a field the candidate removed from an interface the base declared it on is a
   * compatibility change (FAIL, evaluated below), not malformed input. Any other unknown field is.
   */
  const isFieldRemoval = (e: ManifestIssue) => {
    const m = /^components\[[^\]]+\]\.consumes\[([^\]]+)\]\.fieldsUsed\.(.+)$/.exec(e.at);
    return (
      e.code === "unknown_field" &&
      m !== null &&
      bv.manifest?.interfaces.some((i) => i.id === m[1] && i.fields?.[m[2] as string] !== undefined) ===
        true &&
      cv.manifest?.interfaces.some((i) => i.id === m[1] && i.fields !== undefined) === true
    );
  };
  /**
   * An interface left without an emitter because the candidate removed the last one is a compatibility
   * change (its consumers FAIL with no_emitter, evaluated below), not malformed input. An interface that
   * had no emitter in the base either is.
   */
  const isLastEmitterRemoval = (e: ManifestIssue) => {
    const m = /^interfaces\[([^\]]+)\]$/.exec(e.at);
    return (
      e.code === "no_emitter" &&
      m !== null &&
      bv.manifest?.components.some((c) => c.emits.some((x) => x.interface === m[1])) === true
    );
  };
  const inputErrors = [
    ...bv.errors.map((e) => ({ ...e, at: `base:${e.at}` })),
    ...cv.errors
      .filter((e) => !COMPAT_ERROR_CODES.has(e.code) && !isFieldRemoval(e) && !isLastEmitterRemoval(e))
      .map((e) => ({ ...e, at: `candidate:${e.at}` })),
  ];
  const resolve = (sha: string) => (opts.resolveCommit ? opts.resolveCommit(sha) : sha);
  const commit = opts.commit === undefined ? undefined : resolve(opts.commit);
  if (opts.commit !== undefined && commit === undefined)
    inputErrors.push({
      at: "commit",
      code: "commit_unresolved",
      message: `commit ${opts.commit} does not resolve to exactly one commit`,
    });
  const bound: string[] = [];
  const stale: string[] = [];
  const provenance = (): Provenance => ({
    baseDigest: bv.manifest && opts.digest ? opts.digest(canonicalManifest(bv.manifest)) : null,
    candidateDigest: cv.manifest && opts.digest ? opts.digest(canonicalManifest(cv.manifest)) : null,
    commit: commit ?? null,
    evidenceChecked: opts.readSource !== undefined,
    evidenceTree: opts.readSource !== undefined ? { base: "candidate", candidate: "candidate" } : null,
    executions: { bound: [...bound], stale: [...stale] },
  });
  const empty: ImpactReport = {
    format: IMPACT_FORMAT,
    ok: false,
    inputErrors,
    changes: [],
    affectedInterfaces: [],
    boundaries: [],
    parties: [],
    migrations: [],
    effects: [],
    unreachedEffects: [],
    removedEffects: [],
    unknowns: [],
    release: { decision: "block", causes: [] },
    provenance: provenance(),
  };
  if (inputErrors.length > 0 || !bv.manifest || !cv.manifest) return empty;
  const B = bv.manifest;
  const C = cv.manifest;
  // ---- execution records: only those bound to this commit and this candidate count
  const candidateDigest = opts.digest ? opts.digest(canonicalManifest(C)) : undefined;
  const execs: ExecutionRecord[] = [];
  const staleExecs: string[] = [];
  for (const [n, raw] of (opts.executions ?? []).entries()) {
    const p = ExecutionRecordSchema.safeParse(raw);
    if (!p.success) {
      inputErrors.push({
        at: `executions[${n}]`,
        code: "schema",
        message: p.error.issues[0]?.message ?? "invalid",
      });
      continue;
    }
    const recCommit = resolve(p.data.subject.commit);
    const isBound =
      commit !== undefined && recCommit === commit && p.data.subject.candidateDigest === candidateDigest;
    if (isBound) {
      execs.push(p.data);
      bound.push(`executions[${n}]`);
    } else {
      staleExecs.push(`executions[${n}]`);
      stale.push(`executions[${n}]`);
    }
  }
  if (inputErrors.length > 0) return { ...empty, inputErrors, provenance: provenance() };
  const compatErrors = cv.errors;

  const warnAt = new Map<string, Array<{ code: WarningCode; message: string }>>();
  for (const w of cv.warnings) {
    const list = warnAt.get(w.at) ?? [];
    list.push({ code: w.code as WarningCode, message: w.message });
    warnAt.set(w.at, list);
  }
  const globalUnchecked = warnAt.has("$");
  const warningReasons = (at: string, codes: WarningCode[]): Reason[] =>
    (warnAt.get(at) ?? [])
      .filter((w) => codes.includes(w.code))
      .map((w) => ({ code: w.code, at, message: w.message, warning: w.code }));

  const bIf = new Map(B.interfaces.map((i) => [i.id, i]));
  const cIf = new Map(C.interfaces.map((i) => [i.id, i]));
  const bComp = new Map(B.components.map((c) => [c.id, c]));

  // ---- 1. changes
  const changes: string[] = [];
  /**
   * `fields` is "*" once any cause cannot be attributed to named fields (an UNKNOWN). `named` keeps every
   * field a cause did name, even after "*": a named field's FAIL (removal, semantic change) must still be
   * evaluated and must not be masked by an unrelated untraceable change to the same interface.
   */
  const affected = new Map<string, { fields: Set<string> | "*"; named: Set<string>; causes: Set<string> }>();
  const touch = (iface: string, fields: string[] | "*", cause: string) => {
    const a = affected.get(iface) ?? {
      fields: new Set<string>(),
      named: new Set<string>(),
      causes: new Set<string>(),
    };
    if (fields !== "*") for (const f of fields) a.named.add(f);
    if (fields === "*" || a.fields === "*") a.fields = "*";
    else for (const f of fields) a.fields.add(f);
    a.causes.add(cause);
    affected.set(iface, a);
  };
  const changedEdges = new Set<string>(); // "component|role|interface"
  const changedEffects = new Set<string>();

  for (const id of [...new Set([...bIf.keys(), ...cIf.keys()])].sort(cmp)) {
    const b = bIf.get(id);
    const c = cIf.get(id);
    if (!b || !c) {
      changes.push(`interface ${id} ${b ? "removed" : "added"}`);
      touch(id, "*", `interface ${b ? "removed" : "added"}`);
      continue;
    }
    const meta = (i: typeof b) => ({ v: i.version, k: i.kind, w: i.wireId, d: i.definition });
    if (!same(meta(b), meta(c))) {
      changes.push(`interface ${id}: ${b.version} -> ${c.version} (declaration changed)`);
      touch(id, b.fields && c.fields ? [] : "*", "interface declaration changed");
    }
    if (!b.fields || !c.fields) {
      if (!same(b.fields, c.fields)) {
        changes.push(`interface ${id}: field enumeration changed`);
        touch(id, "*", "field enumeration changed");
      }
      continue;
    }
    for (const f of [...new Set([...Object.keys(b.fields), ...Object.keys(c.fields)])].sort(cmp)) {
      const bf = b.fields[f];
      const cf = c.fields[f];
      if (same(bf, cf)) continue;
      changes.push(`interface ${id}: field ${f} ${!bf ? "added" : !cf ? "removed" : "changed"}`);
      touch(id, [f], `field ${f} ${!bf ? "added" : !cf ? "removed" : "changed"}`);
    }
  }
  for (const c of C.components) {
    const b = bComp.get(c.id);
    for (const e of c.emits) {
      const be = b?.emits.find((x) => x.interface === e.interface);
      if (same(be, e)) continue;
      changedEdges.add(`${c.id}|emits|${e.interface}`);
      const diff = [...new Set([...(be?.fieldsSupplied ?? []), ...(e.fieldsSupplied ?? [])])].filter(
        (f) => (be?.fieldsSupplied ?? []).includes(f) !== (e.fieldsSupplied ?? []).includes(f),
      );
      const what = !be
        ? "added"
        : [
            ...(be.version !== e.version ? [`version ${be.version} -> ${e.version}`] : []),
            ...(diff.length > 0 ? [`supplies changed [${diff.sort(cmp).join(", ")}]`] : []),
          ].join("; ") || "declaration changed";
      changes.push(`${c.id} emits ${e.interface}: ${what}`);
      touch(e.interface, be?.fieldsSupplied && e.fieldsSupplied ? diff : "*", `${c.id} emitter changed`);
    }
    for (const u of c.consumes) {
      const bu = b?.consumes.find((x) => x.interface === u.interface);
      if (same(bu, u)) continue;
      changedEdges.add(`${c.id}|consumes|${u.interface}`);
      changes.push(`${c.id} consumes ${u.interface}: ${bu ? "contract changed" : "added"}`);
    }
    for (const d of c.derives) {
      if (
        same(
          b?.derives.find((x) => x.from === d.from && x.to === d.to),
          d,
        )
      )
        continue;
      changes.push(`${c.id} derives ${d.from} -> ${d.to}: changed`);
      touch(d.to, "*", `derivation from ${d.from} changed`);
    }
    for (const e of c.effects) {
      if (
        same(
          b?.effects.find((x) => x.id === e.id),
          e,
        )
      )
        continue;
      changedEffects.add(`${c.id}/${e.id}`);
      changes.push(
        `effect ${c.id}/${e.id}: declaration ${b?.effects.some((x) => x.id === e.id) ? "changed" : "added"}`,
      );
    }
  }
  // removed declarations: everything in the base that the candidate no longer has
  const removedEdges = new Set<string>(); // "component|role|interface"
  const removedEffects: ImpactReport["removedEffects"] = [];
  for (const b of B.components) {
    const c = C.components.find((x) => x.id === b.id);
    if (!c) changes.push(`component ${b.id} removed`);
    for (const e of b.emits)
      if (!c?.emits.some((x) => x.interface === e.interface)) {
        changes.push(`${b.id} emits ${e.interface}: removed`);
        removedEdges.add(`${b.id}|emits|${e.interface}`);
        touch(e.interface, e.fieldsSupplied ?? "*", `${b.id} no longer emits ${e.interface}`);
      }
    for (const u of b.consumes)
      if (!c?.consumes.some((x) => x.interface === u.interface)) {
        changes.push(`${b.id} consumes ${u.interface}: removed`);
        removedEdges.add(`${b.id}|consumes|${u.interface}`);
      }
    for (const d of b.derives)
      if (!c?.derives.some((x) => x.from === d.from && x.to === d.to)) {
        changes.push(`${b.id} derives ${d.from} -> ${d.to}: removed`);
        touch(d.to, "*", `${b.id} no longer derives it from ${d.from}`);
      }
    for (const e of b.effects)
      if (!c?.effects.some((x) => x.id === e.id)) {
        changes.push(`effect ${b.id}/${e.id}: removed`);
        removedEffects.push({
          effect: `${b.id}/${e.id}`,
          finality: e.finality,
          ...(e.finality === "external_irreversible"
            ? { decision: RULES[7].decision, rule: 7 as const }
            : { decision: RULES[8].decision, rule: 8 as const }),
          componentRemoved: !c,
        });
      }
  }
  // compatibility findings the validator made on an edge are evaluated on that edge
  for (const e of compatErrors) {
    const m = /^components\[([^\]]+)\]\.(emits|consumes)\[([^\]]+)\]/.exec(e.at);
    if (m) changedEdges.add(`${m[1]}|${m[2]}|${m[3]}`);
  }
  for (const b of [
    ...C.boundaries,
    ...B.boundaries.filter((x) => !C.boundaries.some((y) => y.id === x.id)),
  ]) {
    const old = B.boundaries.find((x) => x.id === b.id);
    const cur = C.boundaries.find((x) => x.id === b.id);
    if (same(old, cur)) continue;
    const { preserves: op = [], ...orest } = old ?? ({} as Partial<ManifestBoundary>);
    const { preserves: cp = [], ...crest } = cur ?? ({} as Partial<ManifestBoundary>);
    const diff = [...new Set([...op, ...cp])].filter((f) => op.includes(f) !== cp.includes(f)).sort(cmp);
    changes.push(
      `boundary ${b.id}: ${same(orest, crest) ? `preserves changed [${diff.join(", ")}]` : "changed"}`,
    );
    touch(b.interface, same(orest, crest) ? diff : "*", `boundary ${b.id} changed`);
  }
  for (const x of [...C.migrations, ...B.migrations]) {
    if (
      same(
        B.migrations.find((y) => y.id === x.id),
        C.migrations.find((y) => y.id === x.id),
      )
    )
      continue;
    if (changes.includes(`migration ${x.id} changed`)) continue;
    changes.push(`migration ${x.id} changed`);
    touch(x.interface, [x.field], `migration ${x.id} changed`);
  }

  // ---- 2. derived interfaces: a change reaches a derived interface only through what the derivation reads
  const derivedCause = new Map<string, string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const comp of C.components)
      for (const d of comp.derives) {
        const a = affected.get(d.from);
        if (!a || derivedCause.has(`${d.to}<-${d.from}`)) continue;
        const via = d.via ? C.boundaries.find((b) => b.id === d.via) : undefined;
        const reaching =
          a.fields === "*"
            ? ["*"]
            : [...a.fields].filter((f) =>
                via
                  ? fieldPath(chainOf(C, d.from), f).some(
                      (s) => s.step === via.id && s.status.status === "preserved",
                    )
                  : true,
              );
        if (reaching.length === 0) continue;
        derivedCause.set(`${d.to}<-${d.from}`, comp.id);
        touch(
          d.to,
          "*",
          `derived by ${comp.id} from ${d.from} (${reaching.join(", ")}); field mapping not declared`,
        );
        changed = true;
      }
  }

  // ---- 3. field paths for named changed fields
  const pathCache = new Map<string, FieldStep[]>();
  const pathFor = (iface: string, f: string) => {
    const k = `${iface}#${f}`;
    if (!pathCache.has(k)) pathCache.set(k, fieldPath(chainOf(C, iface), f));
    return pathCache.get(k) as FieldStep[];
  };
  const namedFields = (iface: string): string[] => {
    const a = affected.get(iface);
    const fields = cIf.get(iface)?.fields;
    if (!a || !fields) return [];
    return [...a.named].filter((f) => fields[f]).sort(cmp);
  };
  const suppliers = (iface: string, f: string) =>
    C.components.filter((c) => c.emits.some((e) => e.interface === iface && e.fieldsSupplied?.includes(f)));
  /** Emitters that do not declare fieldsSupplied: what they supply is unknown (not "nothing"). */
  const undeclaredSuppliers = (iface: string) =>
    C.components.filter((c) => c.emits.some((e) => e.interface === iface && e.fieldsSupplied === undefined));
  /** Changed fields the base declares and the candidate no longer does. */
  const removedFields = (iface: string): string[] => {
    const a = affected.get(iface);
    const before = bIf.get(iface)?.fields;
    const after = cIf.get(iface)?.fields;
    if (!a || !before || !after) return [];
    return [...a.named].filter((f) => before[f] && !after[f]).sort(cmp);
  };
  const boundaryRows: ImpactReport["boundaries"] = [];
  for (const iface of [...affected.keys()].sort(cmp))
    for (const f of namedFields(iface)) {
      if (suppliers(iface, f).length === 0) continue;
      for (const s of pathFor(iface, f).slice(1))
        boundaryRows.push({ boundary: s.step, interface: iface, field: f, status: s.status, label: s.label });
    }

  /** End of a consumer's path on an interface: its read boundary, or the boundary it derives through. */
  const consumerEnd = (comp: ManifestComponent, iface: string, via: string | undefined) => {
    const chain = chainOf(C, iface).map((b) => b.id);
    const ends = [via, ...comp.derives.filter((d) => d.from === iface).map((d) => d.via)].filter(
      (x): x is string => x !== undefined,
    );
    return ends.sort((a, b) => chain.indexOf(b) - chain.indexOf(a))[0];
  };

  // ---- 4. edges
  const parties: PartyRow[] = [];
  const edgeKey = (c: string, role: string, i: string) => `${c}|${role}|${i}`;
  const isReached = (c: string, role: string, i: string) =>
    affected.has(i) || changedEdges.has(edgeKey(c, role, i));

  for (const comp of C.components) {
    for (const e of comp.emits) {
      if (!isReached(comp.id, "emits", e.interface)) continue;
      const iface = cIf.get(e.interface);
      const at = `components[${comp.id}].emits[${e.interface}]`;
      const reasons: Reason[] = [];
      if (globalUnchecked) reasons.push(...warningReasons("$", ["evidence_unchecked"]));
      if (iface && e.version !== iface.version)
        reasons.push({
          code: "version_mismatch",
          at,
          message: `emits ${e.version}, interface is at ${iface.version}`,
        });
      reasons.push(
        ...warningReasons(`interfaces[${e.interface}]`, ["fields_not_enumerated", "no_declared_consumer"]),
        ...warningReasons(at, ["fields_supplied_undeclared"]),
      );
      const a = affected.get(e.interface);
      if (iface?.fields && a?.fields === "*")
        reasons.push({
          code: [...derivedCause.keys()].some((k) => k.startsWith(`${e.interface}<-`))
            ? "derivation_mapping_undeclared"
            : "change_not_attributable",
          at: `interfaces[${e.interface}]`,
          message: `changed through: ${[...(a?.causes ?? [])].join("; ")}; affected fields cannot be named`,
        });
      if (iface?.fields && e.fieldsSupplied)
        for (const [f, fc] of Object.entries(iface.fields))
          if (!fc.optional && !e.fieldsSupplied.includes(f))
            reasons.push({
              code: "required_field_not_supplied",
              at,
              message: `required field ${f} not supplied`,
            });
      const dispositions: Disposition[] = namedFields(e.interface)
        .filter((f) => e.fieldsSupplied?.includes(f))
        .map((f) => {
          const path = pathFor(e.interface, f);
          const loss = path.find(
            (s) => s.status.status === "first_loss" || s.status.status === "projection_dropped",
          );
          const status = loss?.status ?? { status: "preserved" as const };
          return { field: f, emitter: comp.id, status, label: statusLabel(status), path };
        });
      parties.push({
        component: comp.id,
        role: "emits",
        interface: e.interface,
        reached: true,
        verdict: verdictOf(reasons, FAIL_CODES),
        reasons,
        dispositions,
        evidence: e.evidence,
      });
    }
    for (const u of comp.consumes) {
      const iface = cIf.get(u.interface);
      const at = `components[${comp.id}].consumes[${u.interface}]`;
      const reached = isReached(comp.id, "consumes", u.interface);
      const end = consumerEnd(comp, u.interface, u.via);
      // consumers of a derived interface the changed fields do not reach: listed with their disposition
      const upstream = !reached ? derivedSources(C, u.interface).filter((s) => affected.has(s.from)) : [];
      if (!reached && upstream.length === 0) continue;
      const dispositions: Disposition[] = [];
      const reasons: Reason[] = [];
      if (!reached) {
        for (const s of upstream)
          for (const f of namedFields(s.from))
            for (const em of suppliers(s.from, f)) {
              const path = upTo(pathFor(s.from, f), s.via ?? undefined);
              const last = lastStep(path).status;
              const status: FieldStatus = isLoss(last)
                ? last.status === "unavailable_upstream"
                  ? last
                  : { status: "unavailable_upstream", origin: last as Loss }
                : last;
              dispositions.push({
                field: `${s.from}:${f}`,
                emitter: em.id,
                status,
                label: statusLabel(status),
                path,
              });
            }
        parties.push({
          component: comp.id,
          role: "consumes",
          interface: u.interface,
          reached: false,
          verdict: "PASS",
          reasons: [
            {
              code: "not_reached",
              at,
              message: `${u.interface} is unchanged and the changed upstream fields do not reach its derivation`,
            },
          ],
          dispositions,
          evidence: u.evidence,
        });
        continue;
      }
      if (globalUnchecked) reasons.push(...warningReasons("$", ["evidence_unchecked"]));
      if (iface && !rangeAccepts(u.range, iface.version))
        reasons.push({
          code: "range_excludes_version",
          at,
          message: `${u.range} does not accept ${iface.version}`,
        });
      reasons.push(
        ...warningReasons(`interfaces[${u.interface}]`, ["fields_not_enumerated"]),
        ...warningReasons(at, ["consumer_contract_missing", "unknown_fields_undeclared"]),
      );
      const a = affected.get(u.interface);
      const contract = u.fieldsUsed && Object.keys(u.fieldsUsed).length > 0 ? u.fieldsUsed : undefined;
      if (iface?.fields && contract && a?.fields === "*")
        reasons.push({
          code: derivedSources(C, u.interface).some((s) => affected.has(s.from))
            ? "derivation_mapping_undeclared"
            : "change_not_attributable",
          at: `interfaces[${u.interface}]`,
          message: `changed through: ${[...(a?.causes ?? [])].join("; ")}; affected fields cannot be named`,
        });
      if (!C.components.some((c) => c.emits.some((x) => x.interface === u.interface)))
        reasons.push({
          code: "no_emitter",
          at: `interfaces[${u.interface}]`,
          message: `the candidate removed every emitter of ${u.interface}; ${comp.id} still consumes it`,
        });
      // validator findings on this edge (e.g. a used field its via boundary does not preserve) are FAILs
      for (const e of compatErrors)
        if (e.code === "field_not_available" && e.at.startsWith(`${at}.`))
          reasons.push({ code: e.code, at: e.at, message: e.message });
      const bfields = bIf.get(u.interface)?.fields;
      // a changed consumer contract is re-evaluated on every field it uses, not only on changed fields
      const edgeChanged = changedEdges.has(edgeKey(comp.id, "consumes", u.interface));
      const baseUse = bComp.get(comp.id)?.consumes.find((x) => x.interface === u.interface);
      const baseContract = baseUse?.fieldsUsed;
      // switching to (or adding a consumer with) unknownFields: reject makes every field it does not use
      // a field it rejects, not only fields added in this change
      const nowRejects = u.unknownFields === "reject" && baseUse?.unknownFields !== "reject";
      if (nowRejects && !(iface?.fields && contract))
        reasons.push({
          code: "reject_policy_unverifiable",
          at,
          message: `unknownFields is now reject, but ${iface?.fields ? "the consumer declares no fieldsUsed" : `${u.interface} fields are not enumerated`}: which received fields it would reject is unknown`,
        });
      const fieldsToCheck = [
        ...new Set([
          ...namedFields(u.interface),
          ...(edgeChanged ? Object.keys(contract ?? {}).filter((f) => iface?.fields?.[f]) : []),
          // a used field the candidate removed: the consumer still depends on it (FAIL below)
          ...removedFields(u.interface).filter((f) => contract?.[f]),
          ...(nowRejects || (u.unknownFields === "reject" && a?.fields === "*")
            ? Object.keys(iface?.fields ?? {}).filter((f) => !contract?.[f])
            : []),
        ]),
      ].sort(cmp);
      for (const f of iface?.fields && contract ? fieldsToCheck : []) {
        const fc = iface?.fields?.[f];
        const old = bfields?.[f];
        const cf = contract?.[f];
        const fa = `${at}.fieldsUsed.${f}`;
        const sup = suppliers(u.interface, f);
        for (const em of sup) {
          const path = upTo(pathFor(u.interface, f), end);
          dispositions.push({
            field: f,
            emitter: em.id,
            status: lastStep(path).status,
            label: lastStep(path).label,
            path,
          });
        }
        const readStatus: FieldStatus = upTo(pathFor(u.interface, f), u.via).at(-1)?.status ?? {
          status: "not_supplied",
        };
        if (!cf) {
          // a field the consumer does not use reaches it newly when the policy just became reject, the field
          // is new, or no base emitter explicitly supplied it
          const baseSup = B.components.filter((c) =>
            c.emits.some((e) => e.interface === u.interface && e.fieldsSupplied?.includes(f)),
          );
          if (
            u.unknownFields === "reject" &&
            (nowRejects || !old || baseSup.length === 0) &&
            readStatus.status === "preserved"
          ) {
            const undeclared = undeclaredSuppliers(u.interface);
            if (sup.length > 0)
              reasons.push({
                code: "unknown_field_rejected",
                at,
                message: `${old ? "field" : "new field"} ${f} reaches a consumer that rejects unknown fields (supplied by ${sup.map((c) => c.id).join(", ")})`,
              });
            else if (undeclared.length > 0)
              reasons.push({
                code: "rejected_field_supply_unknown",
                at,
                message: `${undeclared.map((c) => c.id).join(", ")} emit ${u.interface} without declaring fieldsSupplied: whether ${f}, which this consumer rejects, is supplied is unknown`,
              });
          }
          continue;
        }
        if (!fc) {
          reasons.push({
            code: "field_removed",
            at: fa,
            message: `${comp.id} uses ${f}, which ${u.interface} no longer declares`,
          });
          continue;
        }
        const undeclared = undeclaredSuppliers(u.interface);
        if (undeclared.length > 0)
          reasons.push({
            code: "field_supply_undeclared",
            at: fa,
            message: `${undeclared.map((c) => c.id).join(", ")} emit ${u.interface} without declaring fieldsSupplied: whether ${f} is supplied is unknown`,
          });
        else if (sup.length === 0)
          reasons.push({
            code: "field_not_supplied",
            at: fa,
            message: `no emitter supplies used field ${f}`,
          });
        for (const em of sup)
          if (readStatus.status !== "preserved")
            reasons.push({
              code: "field_unavailable",
              at: fa,
              message: `${f} from ${em.id} is ${statusLabel(readStatus)} at ${u.via ?? "the emitted form"}`,
            });
        if (cf.semantic !== fc.semantic || cf.meaning !== fc.meaning || cf.unit !== fc.unit)
          reasons.push({
            code: "semantic_mismatch",
            at: fa,
            message: `uses ${cf.semantic}/m${cf.meaning}/${cf.unit}, field is ${fc.semantic}/m${fc.meaning}/${fc.unit}`,
          });
        if (old && old.type !== fc.type)
          reasons.push({
            code: "type_changed",
            at: fa,
            message: `type ${old.type} -> ${fc.type}; the consumer contract declares no type`,
          });
        if (old && !old.optional && fc.optional)
          reasons.push({
            code: "optionality_relaxed",
            at: fa,
            message: `${f} became optional; handling of absence is not declared`,
          });
        const values = fc.constraints?.enum;
        if (values) {
          // values the consumer has not seen before; accepts.enum is syntactic acceptance only
          const known = old?.constraints?.enum ?? [];
          const fresh = values.filter((v) => !known.includes(v));
          const syntactic = fresh.filter((v) => (cf.accepts?.enum ?? []).includes(v));
          const handled = syntactic.filter((v) => cf.safeHandling?.values.includes(v));
          // values the consumer accepted before (base contract) but no longer accepts are rejected too
          const before = baseContract?.[f]?.accepts?.enum ?? known;
          const narrowed = edgeChanged
            ? values.filter((v) => before.includes(v) && !(cf.accepts?.enum ?? before).includes(v))
            : [];
          const rejected = [...fresh.filter((v) => !syntactic.includes(v)), ...narrowed];
          const list = (xs: string[]) => `[${xs.join(", ")}]`;
          if (rejected.length > 0) {
            if (cf.enumPolicy === "reject_unknown")
              reasons.push({
                code: "enum_rejected",
                at: fa,
                message: `rejects unknown ${f} values ${list(rejected)}`,
              });
            else if (cf.enumPolicy === "ignore_unknown")
              reasons.push({
                code: "enum_no_semantic_fallback",
                at: fa,
                message: `${list(rejected)} not accepted; ignore_unknown is syntactic only, no semantic handling is declared`,
              });
            else
              reasons.push({
                code: "enum_policy_missing",
                at: fa,
                message: `${list(rejected)} not accepted and no enumPolicy`,
                warning: "enum_policy_missing",
              });
          }
          const unhandled = syntactic.filter((v) => !handled.includes(v));
          if (unhandled.length > 0)
            reasons.push({
              code: "enum_accepted_not_handled",
              at: fa,
              message: `${list(unhandled)} accepted syntactically; no safeHandling with source and conformance-test evidence`,
            });
          if (handled.length > 0 && globalUnchecked)
            reasons.push({
              code: "enum_handling_unchecked",
              at: fa,
              message: "safeHandling evidence not checked",
            });
          // a declared test proves nothing until a passing run, bound to this candidate, covers each value
          const tests = (cf.safeHandling?.evidence ?? []).filter((x) => x.role === "test");
          const runs = execs.filter(
            (x): x is Extract<ExecutionRecord, { kind: "conformance" }> =>
              x.kind === "conformance" &&
              x.consumer === comp.id &&
              x.interface === u.interface &&
              x.field === f &&
              x.outcome === "passed" &&
              x.assertions.every((a) => a.passed) &&
              tests.some((t) => t.file === x.test.file && x.test.name === t.symbol),
          );
          const covered = handled.filter((v) => runs.some((x) => x.assertions.some((a) => a.value === v)));
          const unverified = handled.filter((v) => !covered.includes(v));
          if (unverified.length > 0)
            reasons.push({
              code: "enum_handling_unverified",
              at: fa,
              message: `${list(unverified)}: no passing conformance run of the declared test (exact name) for this commit and candidate asserts the value${staleExecs.length ? ` (stale records: ${staleExecs.join(", ")})` : ""}`,
            });
          // Execution Evidence trust boundary: a matching run is the producer's claim until Replay verifies it
          if (covered.length > 0)
            reasons.push({
              code: "conformance_unverified",
              at: fa,
              message: `${list(covered)}: conformance run is unverified until Execution Evidence Replay (M3)`,
            });
        }
        const acc = cf.accepts;
        if (acc?.pattern !== undefined && acc.pattern !== fc.constraints?.pattern)
          reasons.push({
            code: "pattern_not_comparable",
            at: fa,
            message: `accepts /${acc.pattern}/, field declares ${fc.constraints?.pattern ? `/${fc.constraints.pattern}/` : "no pattern"}`,
          });
        if (acc?.min !== undefined && (fc.constraints?.min === undefined || fc.constraints.min < acc.min))
          reasons.push({
            code: "constraint_widened",
            at: fa,
            message: `field min ${fc.constraints?.min ?? "none"} below accepted ${acc.min}`,
          });
        if (acc?.max !== undefined && (fc.constraints?.max === undefined || fc.constraints.max > acc.max))
          reasons.push({
            code: "constraint_widened",
            at: fa,
            message: `field max ${fc.constraints?.max ?? "none"} above accepted ${acc.max}`,
          });
      }
      parties.push({
        component: comp.id,
        role: "consumes",
        interface: u.interface,
        reached: true,
        verdict: verdictOf(reasons, FAIL_CODES),
        reasons,
        dispositions,
        evidence: u.evidence,
      });
    }
  }

  // ---- 5. migrations
  const migrations: MigrationRow[] = [];
  for (const iface of [...affected.keys()].sort(cmp))
    for (const f of namedFields(iface)) {
      const sup = suppliers(iface, f);
      const chain = chainOf(C, iface);
      const path = pathFor(iface, f);
      const users = C.components.filter((c) =>
        c.consumes.some((u) => u.interface === iface && u.fieldsUsed?.[f]),
      );
      const reasons: Reason[] = [];
      const added = !bIf.get(iface)?.fields?.[f];
      for (const user of users) {
        const u = user.consumes.find((x) => x.interface === iface);
        const read = upTo(path, u?.via).at(-1)?.status;
        if (sup.length > 0 && read && read.status !== "preserved")
          reasons.push({
            code: "user_unavailable",
            at: `components[${user.id}]`,
            message: `${user.id} uses ${f}, which is ${statusLabel(read)} at its read point`,
          });
        const throughStorage =
          u?.via !== undefined &&
          chain.slice(0, chain.findIndex((b) => b.id === u.via) + 1).some((b) => b.kind === "storage");
        if (added && throughStorage)
          reasons.push({
            code: "historical_rows",
            at: `components[${user.id}]`,
            message: `${user.id} reads ${f} from stored rows written before the field existed`,
          });
      }
      const lost = sup.length > 0 && path.some((s) => isLoss(s.status));
      const requirement = reasons.length > 0 ? "required" : lost ? "optional" : "none";
      const rec = C.migrations.find((x) => x.interface === iface && x.field === f);
      let status: MigrationRow["status"];
      if (rec) {
        const errs = compatErrors.filter((e) => e.at === `migrations[${rec.id}]`);
        for (const e of errs) reasons.push({ code: e.code, at: e.at, message: e.message });
        // rev 4 §2 / rev 5 §4: declaration (validated above), round-trip observation and a historical-data
        // decision with its evidence. Any missing part keeps the migration open.
        const mat = `migrations[${rec.id}]`;
        const open = (code: string, message: string, warning?: WarningCode) =>
          reasons.push({ code, at: mat, message, ...(warning ? { warning } : {}) });
        if (globalUnchecked)
          open("evidence_unchecked", "declaration evidence not checked against source", "evidence_unchecked");
        if (!rec.roundTrip) open("migration_open", "no round-trip observation", "migration_open");
        // Execution Evidence trust boundary: an observation is not verified until Replay (M3) re-runs it
        else
          open(
            "round_trip_unverified",
            `round-trip observation ${rec.roundTrip.sha256.slice(0, 12)}… is unverified until Execution Evidence Replay (M3)`,
          );
        if (rec.historical === undefined)
          open("historical_undecided", "no historical-data decision", "migration_open");
        if (rec.historical === "backfilled" && !rec.backfill)
          open("backfill_unevidenced", "backfilled without backfill completion evidence", "migration_open");
        if (rec.historical === "backfilled") {
          // implementation evidence shows a backfill exists; only an execution record shows it ran
          const ran = execs.filter(
            (x): x is Extract<ExecutionRecord, { kind: "backfill" }> =>
              x.kind === "backfill" && x.migration === rec.id,
          );
          const succeeded = ran.filter((x) => x.outcome === "succeeded" && x.rows.failed === 0);
          if (ran.length > 0 && succeeded.every((x) => x.rows.processed === 0))
            open(
              succeeded.length > 0 ? "backfill_zero_rows" : "backfill_not_executed",
              succeeded.length > 0
                ? "backfill record processed zero rows: not a successful backfill"
                : "backfill execution for this candidate did not succeed with zero failed rows",
              "migration_open",
            );
          else if (ran.length === 0)
            open(
              "backfill_not_executed",
              `no backfill execution record for this commit and candidate${staleExecs.length ? ` (stale records: ${staleExecs.join(", ")})` : ""}`,
              "migration_open",
            );
          // even a well-formed, bound, successful record is the producer's claim, not a verified execution
          else
            open(
              "execution_unverified",
              "backfill execution record is unverified until Execution Evidence Replay (M3)",
              "migration_open",
            );
        }
        status = reasons.some((r) => r.at === mat) ? "open" : "complete";
      } else
        status =
          requirement === "required" ? "open" : requirement === "optional" ? "not_declared" : "not_needed";
      if (requirement === "none" && !rec && sup.length === 0 && users.length === 0) continue;
      migrations.push({
        interface: iface,
        field: f,
        requirement,
        status,
        migration: rec?.id,
        users: users.map((u) => u.id).sort(cmp),
        reasons,
      });
    }

  // ---- 6. effects
  const effects: EffectRow[] = [];
  const unreachedEffects: string[] = [];
  for (const comp of C.components)
    for (const eff of comp.effects) {
      const id = `${comp.id}/${eff.id}`;
      const own = changedEffects.has(id);
      // prerequisites the base declared and the candidate dropped: the dependency is only asserted gone
      const baseEff = bComp.get(comp.id)?.effects.find((x) => x.id === eff.id);
      const dropped = (baseEff?.prerequisites ?? []).filter((p) => !eff.prerequisites.includes(p));
      const downgraded = baseEff?.finality === "external_irreversible" && eff.finality === "local";
      const finality: ManifestEffect["finality"] = downgraded ? "external_irreversible" : eff.finality;
      const prereqs = eff.prerequisites.filter(
        (p) =>
          own ||
          affected.has(p) ||
          changedEdges.has(edgeKey(comp.id, "emits", p)) ||
          changedEdges.has(edgeKey(comp.id, "consumes", p)) ||
          removedEdges.has(edgeKey(comp.id, "emits", p)) ||
          removedEdges.has(edgeKey(comp.id, "consumes", p)),
      );
      if (prereqs.length === 0 && !own) {
        unreachedEffects.push(id);
        continue;
      }
      const reasons: Reason[] = [];
      if (downgraded && baseEff)
        reasons.push({
          code: "finality_downgrade_unverified",
          at: `components[${comp.id}].effects[${eff.id}]`,
          message: `reclassified ${baseEff.kind}/${baseEff.recovery}/external_irreversible -> ${eff.kind}/${eff.recovery}/local; a declaration does not establish that the external behaviour changed (Replay, M3): evaluated as external_irreversible`,
        });
      const pre: EffectRow["prerequisites"] = [];
      let pathLoss = false;
      let openRequired = false;
      for (const p of [...prereqs].sort(cmp)) {
        const rows = parties.filter((r) => r.component === comp.id && r.interface === p && r.reached);
        let verdict: Verdict;
        if (rows.length === 0) {
          const roles = [
            ...comp.emits.filter((e) => e.interface === p),
            ...comp.consumes.filter((u) => u.interface === p),
          ];
          if (roles.length === 0) {
            verdict = "UNKNOWN";
            reasons.push({
              code: "no_declared_role",
              at: `components[${comp.id}].effects[${eff.id}]`,
              message: `depends on ${p} without an emits or consumes declaration`,
            });
          } else {
            // effect declaration changed but its prerequisite did not: evaluate the standing declarations
            verdict = "UNKNOWN";
            const standing = [
              ...warningReasons(`interfaces[${p}]`, ["fields_not_enumerated"]),
              ...comp.consumes
                .filter((u) => u.interface === p)
                .flatMap((u) =>
                  warningReasons(`components[${comp.id}].consumes[${u.interface}]`, [
                    "consumer_contract_missing",
                    "unknown_fields_undeclared",
                  ]),
                ),
              ...(globalUnchecked ? warningReasons("$", ["evidence_unchecked"]) : []),
            ];
            if (standing.length === 0) verdict = "PASS";
            reasons.push(...standing);
          }
          pre.push({
            interface: p,
            verdict,
            roles: roles.length ? roles.map((r) => ("range" in r ? "consumes" : "emits")) : [],
          });
          continue;
        }
        verdict = worst(rows.map((r) => r.verdict));
        pre.push({ interface: p, verdict, roles: rows.map((r) => r.role) });
        for (const r of rows) {
          for (const x of r.reasons) reasons.push(x);
          if (
            r.dispositions.some(
              (d) =>
                d.path.some(
                  (s) => s.status.status === "first_loss" || s.status.status === "projection_dropped",
                ) || isLoss(d.status),
            )
          )
            pathLoss = true;
        }
        for (const mg of migrations)
          if (
            mg.interface === p &&
            mg.requirement === "required" &&
            mg.status !== "complete" &&
            mg.users.includes(comp.id)
          ) {
            openRequired = true;
            reasons.push({
              code: "required_migration_open",
              at: `migrations(${p}#${mg.field})`,
              message: `required migration for ${mg.field} is ${mg.status}`,
            });
          }
      }
      for (const p of [...dropped].sort(cmp)) {
        // Removing a prerequisite never clears it. It is UNKNOWN until Replay (M3) shows the effect no
        // longer depends on it, and if this change also reaches the component's edges on it, those
        // verdicts still apply: dropping the dependency in the same change cannot hide a FAIL.
        const rows = parties.filter((r) => r.component === comp.id && r.interface === p && r.reached);
        reasons.push({
          code: "prerequisite_removed",
          at: `components[${comp.id}].effects[${eff.id}].prerequisites`,
          message: `${p} is no longer declared a prerequisite; that the effect no longer depends on it is unverified until Replay (M3)`,
        });
        for (const r of rows) for (const x of r.reasons) reasons.push(x);
        pre.push({
          interface: p,
          verdict: worst(["UNKNOWN", ...rows.map((r) => r.verdict)]),
          roles: ["removed", ...rows.map((r) => r.role)],
        });
      }
      const vs = pre.map((x) => x.verdict);
      const rule: Rule = vs.includes("FAIL")
        ? 1
        : openRequired
          ? 2
          : vs.includes("UNKNOWN") || downgraded
            ? finality === "external_irreversible"
              ? 3
              : 4
            : pathLoss
              ? 5
              : 6;
      const dedup = new Map(reasons.map((r) => [`${r.at}|${r.code}|${r.message}`, r]));
      effects.push({
        effect: id,
        component: comp.id,
        kind: eff.kind,
        recovery: eff.recovery,
        finality: eff.finality,
        ...(eff.compensationScope ? { compensationScope: eff.compensationScope } : {}),
        ...(eff.compensatedBy ? { compensatedBy: eff.compensatedBy } : {}),
        ...(eff.limits ? { limits: eff.limits } : {}),
        prerequisites: pre,
        effectiveFinality: finality,
        decision: RULES[rule].decision,
        rule,
        reasons: [...dedup.values()].sort((a, b) => cmp(`${a.at}|${a.code}`, `${b.at}|${b.code}`)),
        evidence: eff.evidence,
      });
    }

  // ---- 7. release decision and unknown index
  const decided = [...effects, ...removedEffects];
  const top = decided.reduce<Decision>((d, e) => (RANK[e.decision] > RANK[d] ? e.decision : d), "allow");
  const unknownIdx = new Map<string, Reason & { consequence?: string; affects: Set<string> }>();
  for (const e of effects)
    for (const r of e.reasons) {
      if (FAIL_CODES.has(r.code)) continue;
      const k = `${r.at}|${r.code}`;
      const x = unknownIdx.get(k) ?? {
        ...r,
        ...(r.warning ? { consequence: WARNING_CONSEQUENCE[r.warning] } : {}),
        affects: new Set<string>(),
      };
      x.affects.add(e.effect);
      unknownIdx.set(k, x);
    }

  const sortParties = (a: PartyRow, b: PartyRow) =>
    cmp(`${a.interface}|${a.component}|${a.role}`, `${b.interface}|${b.component}|${b.role}`);
  return {
    format: IMPACT_FORMAT,
    ok: true,
    inputErrors: [],
    changes: [...new Set(changes)].sort(cmp),
    affectedInterfaces: [...affected.entries()]
      .map(([i, a]) => ({
        interface: i,
        fields: a.fields === "*" ? ("*" as const) : [...a.fields].sort(cmp),
        causes: [...a.causes].sort(cmp),
      }))
      .sort((a, b) => cmp(a.interface, b.interface)),
    boundaries: boundaryRows,
    parties: parties.sort(sortParties),
    migrations,
    effects: effects.sort((a, b) => cmp(a.effect, b.effect)),
    unreachedEffects: unreachedEffects.sort(cmp),
    removedEffects: removedEffects.sort((a, b) => cmp(a.effect, b.effect)),
    provenance: provenance(),
    unknowns: [...unknownIdx.values()]
      .map((u) => ({ ...u, affects: [...u.affects].sort(cmp) }))
      .sort((a, b) => cmp(`${a.at}|${a.code}`, `${b.at}|${b.code}`)),
    release: {
      decision: top,
      causes: decided
        .filter((e) => e.decision === top)
        .map((e) => ({ effect: e.effect, rule: e.rule }))
        .sort((a, b) => cmp(a.effect, b.effect)),
    },
  };
}

/** Interfaces (and derivation boundary) a derived interface is produced from. */
function derivedSources(m: Manifest, iface: string): Array<{ from: string; via?: string }> {
  return m.components.flatMap((c) =>
    c.derives.filter((d) => d.to === iface).map((d) => ({ from: d.from, via: d.via })),
  );
}
