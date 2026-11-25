import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeImpact, type ImpactReport, type ManifestInput } from "../src/compat/index.js";

/**
 * Final bounded remediation for PR #15:
 *   C1: a candidate cannot lower the review level by reclassifying an effect external_irreversible -> local;
 *   C2: unknownFields: reject with emitters that do not declare fieldsSupplied is UNKNOWN, not skipped.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const readSource = (p: string) => {
  const abs = resolve(repoRoot, p);
  return abs.startsWith(`${repoRoot}/`) && existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
};
const real = () =>
  JSON.parse(readFileSync(resolve(here, "../compat/proofmeter.manifest.json"), "utf8")) as ManifestInput;
// biome-ignore lint/suspicious/noExplicitAny: scenario mutation of manifest JSON
type M = any;
const TEL = "proofmeter.telemetry.attempt";
const OPS = "proofmeter.ops-api";
const comp = (m: M, id: string) => m.components.find((c: M) => c.id === id);
const iface = (m: M, id: string) => m.interfaces.find((i: M) => i.id === id);
const emits = (m: M, c: string, i: string) => comp(m, c).emits.find((e: M) => e.interface === i);
const consumes = (m: M, c: string, i: string) => comp(m, c).consumes.find((u: M) => u.interface === i);
const effect = (m: M, c: string, e: string) => comp(m, c).effects.find((x: M) => x.id === e);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const analyze = (base: M, candidate: M) => analyzeImpact(base, candidate, { readSource, digest });
const eff = (r: ImpactReport, id: string) => r.effects.find((x) => x.effect === id);
const party = (r: ImpactReport, c: string, role: string, i: string) =>
  r.parties.find((p) => p.component === c && p.role === role && p.interface === i);
const codes = (xs: Array<{ code: string }> | undefined) => (xs ?? []).map((x) => x.code);

// ---------------------------------------------------------------- C1
describe("C1: an external_irreversible -> local reclassification cannot lower the review level", () => {
  const DISC = "ops-indexer/ops-disclosure"; // disclosure, irreversible, external_irreversible
  const downgrade = (m: M, c = "ops-indexer", e = "ops-disclosure") => {
    Object.assign(effect(m, c, e), {
      kind: "local_record",
      recovery: "forward_correctable",
      finality: "local",
    });
    return m;
  };
  /** ops-disclosure depending only on prerequisites that evaluate PASS. */
  const passOnly = (m: M) => {
    effect(m, "ops-indexer", "ops-disclosure").prerequisites = [TEL, OPS];
    return m;
  };

  it("1. downgrade with UNKNOWN prerequisites: operator_review (rule 3), not allow_with_notice", () => {
    const r = analyze(real(), downgrade(real()));
    expect(r.ok).toBe(true);
    const e = eff(r, DISC);
    expect(e).toMatchObject({
      decision: "operator_review",
      rule: 3,
      effectiveFinality: "external_irreversible",
    });
    expect(codes(e?.reasons)).toContain("finality_downgrade_unverified");
    expect(r.release.decision).toBe("operator_review");
  });

  it("2. downgrade with otherwise PASS prerequisites: still operator_review, not allow", () => {
    const base = passOnly(real());
    const unchanged = analyze(
      base,
      (() => {
        const m = passOnly(real());
        effect(m, "ops-indexer", "ops-disclosure").limits = ["probe"];
        return m;
      })(),
    );
    expect(eff(unchanged, DISC)).toMatchObject({ decision: "allow", rule: 6 }); // the PASS baseline
    const r = analyze(base, downgrade(passOnly(real())));
    expect(eff(r, DISC)).toMatchObject({ decision: "operator_review", rule: 3 });
    expect(r.release.decision).toBe("operator_review");
  });

  it("3. downgrade with a prerequisite FAIL: block (rule 1) is preserved", () => {
    const m = downgrade(real());
    consumes(m, "ops-indexer", TEL).fieldsUsed.ts.unit = "unix_milliseconds(wall)";
    const r = analyze(real(), m);
    expect(eff(r, DISC)).toMatchObject({ decision: "block", rule: 1 });
    expect(codes(eff(r, DISC)?.reasons)).toContain("finality_downgrade_unverified");
    expect(r.release.decision).toBe("block");
  });

  it("4. local -> external_irreversible upgrade: the stricter candidate finality applies, no downgrade reason", () => {
    const m = real();
    Object.assign(effect(m, "mcp-agent", "audit-row"), {
      kind: "disclosure",
      recovery: "irreversible",
      finality: "external_irreversible",
    });
    const r = analyze(real(), m);
    const e = eff(r, "mcp-agent/audit-row");
    expect(e).toMatchObject({
      decision: "operator_review",
      rule: 3,
      effectiveFinality: "external_irreversible",
    });
    expect(codes(e?.reasons)).not.toContain("finality_downgrade_unverified");
  });

  it("5. unchanged classification: as before", () => {
    const m = real();
    effect(m, "ops-indexer", "ops-disclosure").limits = ["probe"];
    const r = analyze(real(), m);
    expect(eff(r, DISC)).toMatchObject({
      decision: "operator_review",
      rule: 3,
      effectiveFinality: "external_irreversible",
    });
    expect(codes(eff(r, DISC)?.reasons)).not.toContain("finality_downgrade_unverified");
    const loc = real();
    effect(loc, "mcp-agent", "audit-row").limits = ["probe"];
    expect(eff(analyze(real(), loc), "mcp-agent/audit-row")).toMatchObject({
      decision: "allow_with_notice",
      rule: 4,
    });
  });

  it("6. a removed external_irreversible effect stays rule 7", () => {
    const m = real();
    comp(m, "ops-indexer").effects = comp(m, "ops-indexer").effects.filter(
      (e: M) => e.id !== "ops-disclosure",
    );
    const r = analyze(real(), m);
    expect(r.removedEffects).toEqual([
      expect.objectContaining({ effect: DISC, decision: "operator_review", rule: 7 }),
    ]);
  });
});

// ---------------------------------------------------------------- C2
describe("C2: unknownFields: reject with undeclared fieldsSupplied", () => {
  const EXTRA = "extra";
  /** A declared optional field that every TEL boundary up to t3 preserves; no emitter lists it. */
  const withExtra = (m: M) => {
    iface(m, TEL).fields[EXTRA] = {
      ...structuredClone(iface(m, TEL).fields.detail),
      semantic: "attempt.extra",
    };
    for (const b of m.boundaries) if (b.interface === TEL && b.kind !== "projection") b.preserves.push(EXTRA);
    return m;
  };
  const rejecting = (m: M) => {
    consumes(m, "ops-indexer", TEL).unknownFields = "reject";
    return m;
  };
  const undeclared = (m: M, c = "provider-api") => {
    delete emits(m, c, TEL).fieldsSupplied;
    return m;
  };
  const supplies = (m: M, c = "mcp-agent") => {
    emits(m, c, TEL).fieldsSupplied.push(EXTRA);
    return m;
  };
  const ix = (r: ImpactReport) => party(r, "ops-indexer", "consumes", TEL);
  const extraReasons = (r: ImpactReport) => (ix(r)?.reasons ?? []).filter((x) => x.message.includes(EXTRA));

  it("explicit absence (every emitter declares, none supplies it): no rejection finding", () => {
    const r = analyze(rejecting(real()), withExtra(rejecting(real())));
    expect(r.ok).toBe(true);
    expect(extraReasons(r)).toEqual([]);
    expect(ix(r)?.verdict).toBe("PASS");
  });

  it("explicit supply: FAIL (unknown_field_rejected), block", () => {
    const r = analyze(rejecting(real()), supplies(withExtra(rejecting(real()))));
    expect(codes(extraReasons(r))).toContain("unknown_field_rejected");
    expect(ix(r)?.verdict).toBe("FAIL");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 1 });
  });

  it("a single undeclared emitter, no declared supplier: UNKNOWN, not skipped", () => {
    const r = analyze(undeclared(rejecting(real())), withExtra(undeclared(rejecting(real()))));
    expect(codes(extraReasons(r))).toContain("rejected_field_supply_unknown");
    expect(ix(r)?.verdict).toBe("UNKNOWN");
    // ops-disclosure is external_irreversible and depends on this consumer edge
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("mixed: one undeclared, one explicit supplier: FAIL is not masked by the UNKNOWN", () => {
    const r = analyze(undeclared(rejecting(real())), supplies(withExtra(undeclared(rejecting(real())))));
    expect(codes(extraReasons(r))).toContain("unknown_field_rejected");
    expect(ix(r)?.verdict).toBe("FAIL");
  });

  it("existing reject policy, an emitter starts supplying an existing unused field: FAIL", () => {
    const base = withExtra(rejecting(real()));
    const r = analyze(base, supplies(withExtra(rejecting(real()))));
    expect(codes(extraReasons(r))).toContain("unknown_field_rejected");
    expect(ix(r)?.verdict).toBe("FAIL");
  });

  it("existing reject policy, an emitter stops declaring fieldsSupplied: UNKNOWN on fields it may now supply", () => {
    const base = withExtra(rejecting(real()));
    const r = analyze(base, undeclared(withExtra(rejecting(real()))));
    expect(codes(extraReasons(r))).toContain("rejected_field_supply_unknown");
    expect(ix(r)?.verdict).not.toBe("PASS");
  });

  it("ignore -> reject with an undeclared emitter: UNKNOWN on the undeclared-only field, FAIL on supplied ones", () => {
    const base = withExtra(undeclared(real()));
    const r = analyze(base, rejecting(withExtra(undeclared(real()))));
    expect(codes(extraReasons(r))).toContain("rejected_field_supply_unknown");
    expect(codes(ix(r)?.reasons)).toContain("unknown_field_rejected"); // e.g. serviceId, supplied by mcp-agent
    expect(ix(r)?.verdict).toBe("FAIL");
  });
});
