import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyzeImpact,
  type ImpactReport,
  type ManifestInput,
  validateManifest,
} from "../src/compat/index.js";

/**
 * M2 Final Remediation (after 7f0b494):
 *   1. HIGH-1: dropping a prerequisite never silently allows;
 *   2. removed effects and components have a deployment policy (rules 7 and 8);
 *   3. a change of a consumer's unknownFields policy is detected on existing fields;
 *   4. R9 with several emitters of one interface;
 *   5. provenance states which source tree the evidence was checked against.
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
const USED = "overview.network.chainId"; // used by dashboard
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
const dropPrereq = (m: M, c: string, e: string, p: string) => {
  const x = effect(m, c, e);
  x.prerequisites = x.prerequisites.filter((y: string) => y !== p);
  return m;
};
const removeUsed = (m: M) => {
  delete iface(m, OPS).fields[USED];
  const e = emits(m, "ops-indexer", OPS);
  e.fieldsSupplied = e.fieldsSupplied.filter((f: string) => f !== USED);
  return m;
};

// ---------------------------------------------------------------- 1. HIGH-1
describe("HIGH-1: dropping a prerequisite never silently allows", () => {
  it("drop + an incompatible change on the dropped interface in the same change: FAIL, block", () => {
    const r = analyze(real(), dropPrereq(removeUsed(real()), "dashboard", "revoke-session", OPS));
    expect(r.ok).toBe(true);
    expect(party(r, "dashboard", "consumes", OPS)?.verdict).toBe("FAIL");
    const e = eff(r, "dashboard/revoke-session");
    expect(e).toMatchObject({ decision: "block", rule: 1 });
    expect(e?.prerequisites.find((p) => p.interface === OPS)).toMatchObject({ verdict: "FAIL" });
    expect(codes(e?.reasons)).toEqual(expect.arrayContaining(["prerequisite_removed", "field_removed"]));
    expect(r.release.decision).toBe("block");
  });

  it("drop alone, external_irreversible effect: UNKNOWN, operator_review (rule 3)", () => {
    const r = analyze(real(), dropPrereq(real(), "dashboard", "revoke-session", OPS));
    const e = eff(r, "dashboard/revoke-session");
    expect(e).toMatchObject({ decision: "operator_review", rule: 3 });
    expect(codes(e?.reasons)).toContain("prerequisite_removed");
    expect(r.release.decision).toBe("operator_review");
  });

  it("drop alone, local effect: allow_with_notice (rule 4), never allow", () => {
    const r = analyze(real(), dropPrereq(real(), "ops-indexer", "index-rows", "proofmeter.registry"));
    expect(eff(r, "ops-indexer/index-rows")).toMatchObject({ decision: "allow_with_notice", rule: 4 });
    expect(r.release.decision).toBe("allow_with_notice");
  });

  it("dropping every prerequisite is not an effect with nothing to check", () => {
    const m = real();
    effect(m, "mcp-agent", "pay-broadcast").prerequisites = [];
    const r = analyze(real(), m);
    const e = eff(r, "mcp-agent/pay-broadcast");
    expect(e?.prerequisites.map((p) => p.verdict)).toEqual(["UNKNOWN", "UNKNOWN", "UNKNOWN"]);
    expect(e).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("drop + removing the consumes edge too: UNKNOWN, operator_review", () => {
    const m = dropPrereq(real(), "mcp-agent", "tool-response", "proofmeter.market-data");
    const a = comp(m, "mcp-agent");
    a.consumes = a.consumes.filter((u: M) => u.interface !== "proofmeter.market-data");
    const r = analyze(real(), m);
    expect(eff(r, "mcp-agent/tool-response")).toMatchObject({ decision: "operator_review", rule: 3 });
  });
});

// ---------------------------------------------------------------- 2. removal policy
describe("Removed effects and components: rules 7 and 8 count toward the release", () => {
  it("an external_irreversible effect removed: operator_review (rule 7)", () => {
    const m = real();
    const a = comp(m, "mcp-agent");
    a.effects = a.effects.filter((e: M) => e.id !== "pay-broadcast");
    const r = analyze(real(), m);
    expect(r.removedEffects).toEqual([
      {
        effect: "mcp-agent/pay-broadcast",
        finality: "external_irreversible",
        decision: "operator_review",
        rule: 7,
        componentRemoved: false,
      },
    ]);
    expect(r.release).toEqual({
      decision: "operator_review",
      causes: [{ effect: "mcp-agent/pay-broadcast", rule: 7 }],
    });
  });

  it("a local effect removed: allow_with_notice (rule 8), not allow", () => {
    const m = real();
    const a = comp(m, "mcp-agent");
    a.effects = a.effects.filter((e: M) => e.id !== "journal-transition");
    const r = analyze(real(), m);
    expect(r.removedEffects[0]).toMatchObject({ decision: "allow_with_notice", rule: 8 });
    expect(r.release.decision).toBe("allow_with_notice");
  });

  it("a removed component removes its effects under the same policy", () => {
    const m = real();
    m.components = m.components.filter((c: M) => c.id !== "session-signer");
    const r = analyze(real(), m);
    expect(r.ok).toBe(true);
    expect(r.changes).toContain("component session-signer removed");
    expect(r.removedEffects).toEqual([
      {
        effect: "session-signer/sign-transaction",
        finality: "external_irreversible",
        decision: "operator_review",
        rule: 7,
        componentRemoved: true,
      },
    ]);
    expect(r.release.decision).toBe("operator_review");
  });

  it("removing an effect another effect is compensated by is invalid input (block)", () => {
    const m = real();
    const o = comp(m, "owner");
    o.effects = o.effects.filter((e: M) => e.id !== "create-session");
    const r = analyze(real(), m);
    expect(r.ok).toBe(false);
    expect(codes(r.inputErrors)).toContain("unknown_effect");
    expect(r.release.decision).toBe("block");
  });
});

// ---------------------------------------------------------------- 3. unknownFields policy
describe("unknownFields policy change is evaluated on existing fields", () => {
  it("ignore -> reject: fields the consumer does not use but receives are rejected (FAIL, block)", () => {
    const m = real();
    consumes(m, "ops-indexer", TEL).unknownFields = "reject";
    const r = analyze(real(), m);
    const p = party(r, "ops-indexer", "consumes", TEL);
    expect(p?.verdict).toBe("FAIL");
    expect(codes(p?.reasons)).toContain("unknown_field_rejected");
    expect(r.release.decision).toBe("block");
  });

  it("reject -> ignore is a relaxation: no rejection finding", () => {
    const base = real();
    consumes(base, "ops-indexer", TEL).unknownFields = "reject";
    const r = analyze(base, real());
    expect(codes(party(r, "ops-indexer", "consumes", TEL)?.reasons)).not.toContain("unknown_field_rejected");
  });

  it("ignore -> reject where the received fields are not enumerated: UNKNOWN, not PASS", () => {
    const m = real();
    consumes(m, "provider-api", "proofmeter.vault-events").unknownFields = "reject";
    const r = analyze(real(), m);
    const p = party(r, "provider-api", "consumes", "proofmeter.vault-events");
    expect(codes(p?.reasons)).toContain("reject_policy_unverifiable");
    expect(p?.verdict).toBe("UNKNOWN");
    expect(eff(r, "provider-api/data-delivery")).toMatchObject({ decision: "operator_review", rule: 3 });
  });
});

// ---------------------------------------------------------------- 4. R9, several emitters
describe("R9 with several emitters of one interface", () => {
  // telemetry.attempt is emitted by provider-api and mcp-agent; ops-indexer uses ts and chainTs
  const tighten = (f: string) => (m: M) => {
    iface(m, TEL).fields[f].constraints = { ...(iface(m, TEL).fields[f].constraints ?? {}), min: 1 };
    return m;
  };
  const undeclared = (m: M) => {
    delete emits(m, "provider-api", TEL).fieldsSupplied;
    return m;
  };

  it("both declared, the field supplied by one of them: PASS", () => {
    const r = analyze(real(), tighten("chainTs")(real()));
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("PASS");
  });

  for (const f of ["ts", "chainTs"])
    it(`one emitter undeclared, the other declares ${f === "ts" ? "it" : "it (only that one)"}: UNKNOWN on ${f}, never PASS or FAIL`, () => {
      const r = analyze(undeclared(real()), tighten(f)(undeclared(real())));
      expect(r.ok).toBe(true);
      const p = party(r, "ops-indexer", "consumes", TEL);
      expect(codes(p?.reasons)).toContain("field_supply_undeclared");
      expect(codes(p?.reasons)).not.toContain("field_not_supplied");
      expect(p?.verdict).toBe("UNKNOWN");
      expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
    });

  it("one emitter undeclared, the declared one drops the field: still UNKNOWN (the other may supply it)", () => {
    const cand = tighten("chainTs")(undeclared(real()));
    const e = emits(cand, "mcp-agent", TEL);
    e.fieldsSupplied = e.fieldsSupplied.filter((x: string) => x !== "chainTs");
    const r = analyze(undeclared(real()), cand);
    const p = party(r, "ops-indexer", "consumes", TEL);
    expect(codes(p?.reasons)).toContain("field_supply_undeclared");
    expect(p?.verdict).toBe("UNKNOWN");
  });

  it("both undeclared: UNKNOWN, naming both emitters", () => {
    const both = (m: M) => {
      undeclared(m);
      delete emits(m, "mcp-agent", TEL).fieldsSupplied;
      return m;
    };
    const r = analyze(both(real()), tighten("ts")(both(real())));
    const p = party(r, "ops-indexer", "consumes", TEL);
    const msg = p?.reasons.find((x) => x.code === "field_supply_undeclared")?.message ?? "";
    expect(msg).toMatch(/mcp-agent/);
    expect(msg).toMatch(/provider-api/);
    expect(p?.verdict).toBe("UNKNOWN");
  });
});

// ---------------------------------------------------------------- 5. source provenance
describe("Source provenance: the report says which tree the evidence was checked against", () => {
  it("with readSource: base and candidate evidence both checked against the candidate tree", () => {
    const r = analyze(real(), real());
    expect(r.provenance.evidenceTree).toEqual({ base: "candidate", candidate: "candidate" });
  });

  it("without readSource: nothing checked", () => {
    const r = analyzeImpact(real(), real(), { digest });
    expect(r.provenance.evidenceTree).toBeNull();
    expect(r.provenance.evidenceChecked).toBe(false);
  });
});

// ---------------------------------------------------------------- OCR follow-up (A–F)
describe("OCR follow-up after 995232c", () => {
  const VE = "proofmeter.vault-events";
  const handling = (file = "no/such/file.ts") => ({
    values: ["x"],
    evidence: [
      { file, symbol: "nope", role: "implementation" },
      { file, symbol: "nope", role: "test" },
    ],
  });
  const onUnenumerated = (m: M, file?: string) => {
    consumes(m, "provider-api", VE).fieldsUsed = {
      x: {
        semantic: "s",
        meaning: 1,
        unit: "u",
        accepts: { enum: ["x"] },
        safeHandling: handling(file),
        evidence: [
          { file: "packages/shared/src/verify.ts", symbol: "verifyPayment", role: "implementation" },
        ],
      },
    };
    return m;
  };

  it("A: safeHandling on an unenumerated interface is a warning (UNKNOWN), not invalid input", () => {
    const m = onUnenumerated(real(), "packages/shared/src/verify.ts");
    (m as M).components
      .find((c: M) => c.id === "provider-api")
      .consumes.find((u: M) => u.interface === VE)
      .fieldsUsed.x.safeHandling.evidence.forEach((e: M) => {
        e.symbol = "verifyPayment";
      });
    const v = validateManifest(m, { readSource });
    expect(codes(v.errors)).not.toContain("safe_handling_not_enum");
    expect(codes(v.warnings)).toContain("safe_handling_unverifiable");
    const r = analyze(real(), m);
    expect(r.ok).toBe(true);
    expect(party(r, "provider-api", "consumes", VE)?.verdict).not.toBe("PASS");
  });

  it("A: its evidence is still checked against source", () => {
    expect(codes(validateManifest(onUnenumerated(real()), { readSource }).errors)).toContain(
      "evidence_file_missing",
    );
  });

  it("D: safeHandling on an undeclared field reports unknown_field only", () => {
    const m = real();
    const u = consumes(m, "ops-indexer", TEL);
    u.fieldsUsed.neverDeclared = { ...structuredClone(u.fieldsUsed.outcome), safeHandling: handling() };
    const errs = codes(validateManifest(m).errors);
    expect(errs).toContain("unknown_field");
    expect(errs).not.toContain("safe_handling_not_enum");
  });

  it("B: removing the last emitter of an interface is evaluated, not invalid input", () => {
    const m = real();
    const p = comp(m, "provider-api");
    p.emits = p.emits.filter((e: M) => e.interface !== "proofmeter.market-data");
    const r = analyze(real(), m);
    expect(r.ok).toBe(true);
    expect(r.changes).toContain("provider-api emits proofmeter.market-data: removed");
    const c = party(r, "mcp-agent", "consumes", "proofmeter.market-data");
    expect(c?.verdict).toBe("FAIL");
    expect(codes(c?.reasons)).toContain("no_emitter");
    expect(eff(r, "mcp-agent/tool-response")).toMatchObject({ decision: "block", rule: 1 });
    expect(r.release.decision).toBe("block");
  });

  it("B: an interface with no emitter in the base too stays invalid input", () => {
    const m = real();
    const p = comp(m, "provider-api");
    p.emits = p.emits.filter((e: M) => e.interface !== "proofmeter.market-data");
    const r = analyze(m, m);
    expect(r.ok).toBe(false);
    expect(codes(r.inputErrors)).toContain("no_emitter");
  });

  it("E: a dropped prerequisite is marked removed in the effect's prerequisites", () => {
    const r = analyze(real(), dropPrereq(real(), "dashboard", "revoke-session", OPS));
    expect(
      eff(r, "dashboard/revoke-session")?.prerequisites.find((p) => p.interface === OPS)?.roles,
    ).toContain("removed");
  });
});
