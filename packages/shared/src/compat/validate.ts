import { type Evidence, type Manifest, ManifestSchema } from "./schema.js";

export interface ManifestIssue {
  /** Where in the manifest, e.g. "components[provider-api].emits[proofmeter.audit]". */
  at: string;
  code: string;
  message: string;
}

export interface ManifestValidation {
  ok: boolean;
  manifest?: Manifest;
  /** Structural, referential or evidence violations. Any error makes the manifest invalid. */
  errors: ManifestIssue[];
  /** Declarations that are valid but unresolved (e.g. fields not enumerated): later stages report UNKNOWN. */
  warnings: ManifestIssue[];
}

export interface ValidateOptions {
  /**
   * Reads a repository file by its manifest path; returns undefined if it does not exist. When given,
   * every evidence entry is checked: the file must exist and contain `symbol` verbatim.
   */
  readSource?: (path: string) => string | undefined;
}

/**
 * Every warning the validator can emit, and what it means for later evaluation (M2). A warning is an
 * unresolved declaration: the evaluation it affects must be UNKNOWN, never an implicit PASS.
 */
export const WARNING_CONSEQUENCE = {
  fields_not_enumerated: "semantic evaluation of every consumer of the interface is UNKNOWN",
  consumer_contract_missing: "semantic evaluation of this consumer edge is UNKNOWN",
  unknown_fields_undeclared: "execution evaluation of this consumer edge is UNKNOWN",
  enum_policy_missing: "semantic evaluation of an enum widening on this field is UNKNOWN",
  fields_supplied_undeclared: "the emitter check for this interface is UNKNOWN",
  no_declared_consumer:
    "no in-repository consumer is declared; consumers outside the manifest are not evaluated (UNKNOWN)",
  component_unversioned:
    "informational: no package version, so changes to this component cannot be versioned",
  migration_open: "the migration is not complete; it remains open (never treated as done)",
  safe_handling_unverifiable:
    "safeHandling on an interface whose fields are not enumerated cannot be checked; it is UNKNOWN, never PASS",
  evidence_unchecked: "no declaration has been checked against source; every evaluation is UNKNOWN",
} as const;
export type WarningCode = keyof typeof WARNING_CONSEQUENCE;

const parseVer = (v: string) => v.replace(/^\^/, "").split(".").map(Number) as [number, number];
/** ^A.B accepts A.C for C >= B (same MAJOR). */
export function rangeAccepts(range: string, version: string): boolean {
  const [ra, rb] = parseVer(range);
  const [va, vb] = parseVer(version);
  return ra === va && vb >= rb;
}

/**
 * Structural validation of a manifest (M1). It never infers missing information: anything it cannot
 * establish from the declarations (and, with `readSource`, from the cited source) is reported.
 */
export function validateManifest(input: unknown, opts: ValidateOptions = {}): ManifestValidation {
  const parsed = ManifestSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({
        at: i.path.join(".") || "$",
        code: "schema",
        message: i.message,
      })),
      warnings: [],
    };
  const m = parsed.data;
  const errors: ManifestIssue[] = [];
  const warnings: ManifestIssue[] = [];
  const err = (at: string, code: string, message: string) => errors.push({ at, code, message });
  const warn = (at: string, code: WarningCode, message: string) => warnings.push({ at, code, message });
  const evidenceRefs: Array<[string, Evidence]> = [];
  const cite = (at: string, ev: Evidence[]) => {
    for (const e of ev) evidenceRefs.push([at, e]);
  };

  // ---- identities
  const dupes = (ids: string[], what: string) => {
    const seen = new Set<string>();
    for (const x of ids) {
      if (seen.has(x)) err(`${what}[${x}]`, "duplicate_id", `duplicate ${what} id "${x}"`);
      seen.add(x);
    }
  };
  dupes(
    m.interfaces.map((i) => i.id),
    "interfaces",
  );
  dupes(
    m.components.map((c) => c.id),
    "components",
  );
  dupes(
    m.boundaries.map((b) => b.id),
    "boundaries",
  );
  dupes(
    m.migrations.map((x) => x.id),
    "migrations",
  );
  const ifaces = new Map(m.interfaces.map((i) => [i.id, i]));
  const comps = new Map(m.components.map((c) => [c.id, c]));
  const bounds = new Map(m.boundaries.map((b) => [b.id, b]));
  const effects = new Map<string, Manifest["components"][number]["effects"][number]>();
  for (const c of m.components) {
    dupes(
      c.effects.map((e) => `${c.id}/${e.id}`),
      "effects",
    );
    for (const e of c.effects) effects.set(`${c.id}/${e.id}`, e);
  }

  // ---- interfaces
  for (const i of m.interfaces) {
    const at = `interfaces[${i.id}]`;
    cite(`${at}.definition`, i.definition);
    if (i.wireId !== undefined) {
      const major = parseVer(i.version)[0];
      if (!new RegExp(`(/v|-v|@)${major}$`).test(i.wireId))
        err(at, "wire_major_mismatch", `wireId "${i.wireId}" does not carry MAJOR ${major}`);
    }
    if (!i.fields) warn(at, "fields_not_enumerated", "fields not enumerated: semantic evaluation is UNKNOWN");
    else
      for (const [f, fc] of Object.entries(i.fields)) {
        const c = fc.constraints;
        if (c?.min !== undefined && c.max !== undefined && c.min > c.max)
          err(`${at}.fields.${f}`, "invalid_constraints", "min > max");
      }
    const emitters = m.components.filter((c) => c.emits.some((e) => e.interface === i.id));
    if (emitters.length === 0) err(at, "no_emitter", `interface ${i.id} has no emitting component`);
    if (!m.components.some((c) => c.consumes.some((u) => u.interface === i.id)))
      warn(at, "no_declared_consumer", `no component in the manifest consumes ${i.id}`);
  }
  const fieldOf = (iface: string, f: string) => ifaces.get(iface)?.fields?.[f];

  // ---- boundaries: references, ordering, preserved fields
  for (const b of m.boundaries) {
    const at = `boundaries[${b.id}]`;
    cite(at, b.evidence);
    const i = ifaces.get(b.interface);
    if (!i) err(at, "unknown_interface", `unknown interface ${b.interface}`);
    if (!comps.has(b.implementedIn)) err(at, "unknown_component", `unknown component ${b.implementedIn}`);
    if (b.after !== null) {
      const prev = bounds.get(b.after);
      if (!prev) err(at, "unknown_boundary", `after: unknown boundary ${b.after}`);
      else if (prev.interface !== b.interface)
        err(at, "boundary_interface_mismatch", `after ${b.after} is on ${prev.interface}`);
      else
        for (const f of b.preserves)
          if (!prev.preserves.includes(f))
            err(at, "preserves_lost_field", `preserves ${f}, which ${b.after} does not preserve`);
    }
    if (i?.fields) {
      for (const f of b.preserves)
        if (!i.fields[f]) err(at, "unknown_field", `preserves undeclared field ${f}`);
    } else if (i) warn(at, "fields_not_enumerated", "cannot check preserved fields");
  }
  // one chain per interface: no cycles, at most one first boundary, no forks
  for (const iface of new Set(m.boundaries.map((b) => b.interface))) {
    const chain = m.boundaries.filter((b) => b.interface === iface);
    if (chain.filter((b) => b.after === null).length > 1)
      err(`boundaries(${iface})`, "multiple_heads", "more than one boundary with after: null");
    for (const b of chain)
      if (chain.filter((x) => x.after === b.id).length > 1)
        err(`boundaries[${b.id}]`, "boundary_fork", "more than one boundary follows it");
    for (const b of chain) {
      const seen = new Set<string>();
      let cur: string | null = b.id;
      while (cur !== null) {
        if (seen.has(cur)) {
          err(`boundaries[${b.id}]`, "boundary_cycle", "boundary chain has a cycle");
          break;
        }
        seen.add(cur);
        cur = bounds.get(cur)?.after ?? null;
      }
    }
  }

  // ---- components
  for (const c of m.components) {
    const at = `components[${c.id}]`;
    cite(at, c.evidence);
    if (c.version === "unversioned")
      warn(at, "component_unversioned", "no package version: temporal history cannot be tracked by version");
    for (const e of c.emits) {
      const a = `${at}.emits[${e.interface}]`;
      cite(a, e.evidence);
      const i = ifaces.get(e.interface);
      if (!i) {
        err(a, "unknown_interface", `unknown interface ${e.interface}`);
        continue;
      }
      if (e.version !== i.version)
        err(a, "version_mismatch", `emits ${e.version}, interface is at ${i.version}`);
      if (i.fields) {
        if (!e.fieldsSupplied)
          warn(a, "fields_supplied_undeclared", "emitter does not declare fieldsSupplied");
        else {
          for (const f of e.fieldsSupplied)
            if (!i.fields[f]) err(a, "unknown_field", `supplies undeclared ${f}`);
          for (const [f, fc] of Object.entries(i.fields))
            if (!fc.optional && !e.fieldsSupplied.includes(f))
              err(a, "required_field_not_supplied", `required field ${f} not supplied`);
        }
      }
    }
    for (const u of c.consumes) {
      const a = `${at}.consumes[${u.interface}]`;
      cite(a, u.evidence);
      const i = ifaces.get(u.interface);
      if (!i) {
        err(a, "unknown_interface", `unknown interface ${u.interface}`);
        continue;
      }
      if (!rangeAccepts(u.range, i.version))
        err(a, "range_excludes_version", `range ${u.range} does not accept ${i.id}@${i.version}`);
      if (c.emits.some((e) => e.interface === u.interface))
        err(a, "self_dependency", "component consumes an interface it emits");
      if (u.via !== undefined) {
        const b = bounds.get(u.via);
        if (!b) err(a, "unknown_boundary", `via: unknown boundary ${u.via}`);
        else if (b.interface !== u.interface)
          err(a, "boundary_interface_mismatch", `via ${u.via} is on ${b.interface}`);
      }
      if (u.unknownFields === undefined)
        warn(a, "unknown_fields_undeclared", "unknownFields not declared: execution evaluation is UNKNOWN");
      if (!u.fieldsUsed || Object.keys(u.fieldsUsed).length === 0)
        warn(
          a,
          "consumer_contract_missing",
          "no consumer semantic contracts: semantic evaluation is UNKNOWN",
        );
      else
        for (const [f, cf] of Object.entries(u.fieldsUsed)) {
          const fa = `${a}.fieldsUsed.${f}`;
          cite(fa, cf.evidence);
          // safeHandling evidence is always checked, and only an enum-constrained field can carry it
          if (cf.safeHandling) cite(`${fa}.safeHandling`, cf.safeHandling.evidence);
          const fc = fieldOf(u.interface, f);
          if (!i.fields) {
            // cannot be established either way: UNKNOWN, not invalid input
            if (cf.safeHandling)
              warn(
                fa,
                "safe_handling_unverifiable",
                `safeHandling on ${f}: ${u.interface} fields are not enumerated, so it cannot be checked`,
              );
            continue; // fields_not_enumerated is warned on the interface
          }
          if (!fc) {
            err(fa, "unknown_field", `uses undeclared field ${f}`); // also covers a safeHandling on it
            continue;
          }
          if (cf.safeHandling && !fc.constraints?.enum)
            err(
              fa,
              "safe_handling_not_enum",
              `safeHandling on ${f}, which has no enum constraint on ${u.interface}`,
            );
          if (u.via !== undefined && !bounds.get(u.via)?.preserves.includes(f))
            err(fa, "field_not_available", `field ${f} is not preserved at ${u.via}`);
          if (cf.safeHandling) {
            for (const v of cf.safeHandling.values)
              if (!(cf.accepts?.enum ?? []).includes(v))
                err(fa, "safe_handling_not_accepted", `safeHandling value ${v} is not in accepts.enum`);
          }
          if (fc.constraints?.enum && cf.enumPolicy === undefined)
            warn(fa, "enum_policy_missing", "enum field without enumPolicy: enum widening is UNKNOWN");
        }
    }
    for (const d of c.derives) {
      const a = `${at}.derives[${d.from}->${d.to}]`;
      cite(a, d.evidence);
      if (!ifaces.has(d.from)) err(a, "unknown_interface", `unknown interface ${d.from}`);
      if (!ifaces.has(d.to)) err(a, "unknown_interface", `unknown interface ${d.to}`);
      if (d.from === d.to) err(a, "self_derivation", "derives an interface from itself");
      if (!c.consumes.some((u) => u.interface === d.from))
        err(a, "derives_without_consumes", `derives from ${d.from} without consuming it`);
      if (!c.emits.some((e) => e.interface === d.to))
        err(a, "derives_without_emits", `derives ${d.to} without emitting it`);
      if (d.via !== undefined) {
        const b = bounds.get(d.via);
        if (!b) err(a, "unknown_boundary", `via: unknown boundary ${d.via}`);
        else {
          if (b.interface !== d.from)
            err(a, "boundary_interface_mismatch", `via ${d.via} is on ${b.interface}`);
          if ((b.kind === "projection") !== (d.propagation === "projection"))
            err(a, "propagation_mismatch", `propagation ${d.propagation} but ${d.via} is a ${b.kind}`);
        }
      }
    }
    for (const e of c.effects) {
      const a = `${at}.effects[${e.id}]`;
      cite(a, e.evidence);
      for (const p of e.prerequisites)
        if (!ifaces.has(p)) err(a, "unknown_interface", `prerequisite ${p} is not a declared interface`);
      // recovery / finality / kind combinations
      if (e.kind === "local_record" && e.finality !== "local")
        err(a, "invalid_finality", "a local record has local finality");
      if (e.kind !== "local_record" && e.finality !== "external_irreversible")
        err(a, "invalid_finality", `${e.kind} leaves the boundary: finality must be external_irreversible`);
      if (e.recovery === "reversible" && e.finality !== "local")
        err(a, "invalid_recovery", "reversible requires local finality (a true inverse inside the boundary)");
      if (e.recovery === "forward_correctable" && e.kind !== "local_record")
        err(a, "invalid_recovery", "forward_correctable applies to local records only");
      if (e.kind === "authorization_token" && e.recovery !== "irreversible")
        err(a, "invalid_recovery", "an authorization token is treated as irreversible once it exists");
      if (e.kind === "disclosure" && e.recovery !== "irreversible")
        err(a, "invalid_recovery", "a disclosure cannot be undone");
      if (e.recovery === "compensatable") {
        if (e.compensationScope === undefined)
          err(a, "missing_compensation_scope", "compensatable effect needs compensationScope");
        if (e.compensatedBy === undefined)
          err(a, "missing_compensated_by", "compensatable effect needs compensatedBy");
        else if (!effects.has(e.compensatedBy))
          err(a, "unknown_effect", `compensatedBy: unknown effect ${e.compensatedBy}`);
        if (
          e.compensationScope !== undefined &&
          e.compensationScope !== "state_restoration" &&
          !e.limits?.length
        )
          err(a, "missing_limits", "a partial compensation must state its limits");
      } else {
        if (e.compensationScope !== undefined)
          err(a, "unexpected_compensation_scope", "compensationScope only applies to compensatable effects");
        if (e.compensatedBy !== undefined)
          err(a, "unexpected_compensated_by", "compensatedBy only applies to compensatable effects");
      }
      if (e.kind === "authorization_token" && e.retention !== "forbidden")
        err(a, "invalid_retention", "raw authorization tokens must never be retained");
    }
  }

  // ---- migrations
  for (const x of m.migrations) {
    const at = `migrations[${x.id}]`;
    cite(at, x.declaration);
    const i = ifaces.get(x.interface);
    if (!i) {
      err(at, "unknown_interface", `unknown interface ${x.interface}`);
      continue;
    }
    if (i.fields && !i.fields[x.field]) err(at, "unknown_field", `field ${x.field} not declared on ${i.id}`);
    for (const b of x.boundaries) {
      const bb = bounds.get(b);
      if (!bb) err(at, "unknown_boundary", `unknown boundary ${b}`);
      else if (bb.interface !== x.interface)
        err(at, "boundary_interface_mismatch", `${b} is on ${bb.interface}`);
      else if (!bb.preserves.includes(x.field))
        err(at, "migration_not_declared", `${b} does not preserve ${x.field} in this manifest`);
    }
    if (x.backfill) cite(`${at}.backfill`, x.backfill);
    if (x.historical === undefined)
      warn(at, "migration_open", "no historical-data decision: migration remains open");
    if (x.historical === "backfilled" && !x.backfill)
      warn(at, "migration_open", "backfilled without backfill evidence: migration remains open");
    if (x.historical !== "backfilled" && x.backfill)
      err(at, "unexpected_backfill", "backfill evidence only applies to historical: backfilled");
    if (x.historical === "null_for_historical") {
      const users = m.components.flatMap((c) =>
        c.consumes
          .filter((u) => u.interface === x.interface && u.fieldsUsed?.[x.field])
          .map((u) => [c.id, u.fieldsUsed?.[x.field]] as const),
      );
      for (const [cid, f] of users)
        if (f?.missingHistorical !== "allowed")
          err(at, "null_for_historical_not_permitted", `${cid} does not declare missingHistorical: allowed`);
    }
    if (!x.roundTrip) warn(at, "migration_open", "no round-trip observation: migration remains open");
  }

  // ---- evidence
  if (opts.readSource) {
    const cache = new Map<string, string | undefined>();
    for (const [at, e] of evidenceRefs) {
      if (!cache.has(e.file)) cache.set(e.file, opts.readSource(e.file));
      const text = cache.get(e.file);
      if (text === undefined) err(at, "evidence_file_missing", `${e.file} not found`);
      else if (!text.includes(e.symbol)) err(at, "evidence_symbol_missing", `"${e.symbol}" not in ${e.file}`);
    }
  } else warn("$", "evidence_unchecked", "source evidence not checked (no readSource)");

  return { ok: errors.length === 0, manifest: m, errors, warnings };
}
