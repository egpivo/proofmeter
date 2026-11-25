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
import { manifestDigest, sha256Hex } from "../src/node/digest.js";

/**
 * Regression tests for the adjudicated M2 review findings (independent reviewer + OpenCodeReview).
 * Each test was run against f9800c7 and failed there; see the review report.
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
const comp = (m: M, id: string) => m.components.find((c: M) => c.id === id);
const consumes = (m: M, c: string, i: string) => comp(m, c).consumes.find((u: M) => u.interface === i);
const run = (candidate: M, extra: Record<string, unknown> = {}) =>
  analyzeImpact(real(), candidate, { readSource, digest: sha256Hex, ...extra });
const eff = (r: ImpactReport, id: string) => r.effects.find((x) => x.effect === id);
const party = (r: ImpactReport, c: string, role: string, i: string) =>
  r.parties.find((p) => p.component === c && p.role === role && p.interface === i);

describe("R1 (HIGH-1): a consumer-contract-only change is evaluated", () => {
  it("reading a field its new via boundary drops is FAIL and blocks, not allow", () => {
    const m = real();
    const u = consumes(m, "ops-indexer", TEL);
    u.via = "t4";
    u.fieldsUsed.source = {
      semantic: "attempt.recorder",
      meaning: 1,
      unit: "enum",
      accepts: { enum: ["mcp-server", "provider-api"] },
      enumPolicy: "reject_unknown",
      evidence: u.fieldsUsed.ts.evidence,
    };
    const r = run(m);
    expect(r.ok).toBe(true);
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("FAIL");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 1 });
    expect(r.release.decision).toBe("block");
  });

  it("a unit change in the consumer's own contract is a semantic FAIL", () => {
    const m = real();
    consumes(m, "ops-indexer", TEL).fieldsUsed.ts.unit = "unix_milliseconds(wall)";
    const r = run(m);
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toContain(
      "semantic_mismatch",
    );
    expect(r.release.decision).toBe("block");
  });

  it("narrowing accepts.enum under reject_unknown is FAIL", () => {
    const m = real();
    consumes(m, "ops-indexer", TEL).fieldsUsed.outcome.accepts.enum = ["success", "failed"];
    const r = run(m);
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toContain("enum_rejected");
    expect(r.release.decision).toBe("block");
  });
});

describe("R2 (HIGH-2): removed declarations are detected", () => {
  it("removing one of two emitters of an interface is a change, and its consumers are evaluated", () => {
    const m = real();
    const a = comp(m, "mcp-agent");
    a.emits = a.emits.filter((e: M) => e.interface !== TEL);
    const r = run(m);
    expect(r.ok).toBe(true);
    expect(r.changes).toContain(`mcp-agent emits ${TEL}: removed`);
    expect(r.affectedInterfaces.map((x) => x.interface)).toContain(TEL);
    // chainTs and amountRaw were supplied only by mcp-agent and ops-indexer uses them
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("FAIL");
    expect(r.release.decision).toBe("block");
  });

  it("removing a consumes edge reaches the component's effects that depend on that interface", () => {
    const m = real();
    const a = comp(m, "mcp-agent");
    a.consumes = a.consumes.filter((u: M) => u.interface !== "proofmeter.market-data");
    const r = run(m);
    expect(r.changes).toContain("mcp-agent consumes proofmeter.market-data: removed");
    expect(eff(r, "mcp-agent/tool-response")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("removing a derivation affects the derived interface", () => {
    const m = real();
    const o = comp(m, "ops-indexer");
    o.derives = o.derives.filter((d: M) => d.from !== "proofmeter.vault-events");
    const r = run(m);
    expect(r.changes).toContain("ops-indexer derives proofmeter.vault-events -> proofmeter.ops-api: removed");
    expect(r.affectedInterfaces.map((x) => x.interface)).toContain("proofmeter.ops-api");
    expect(eff(r, "dashboard/revoke-session")?.decision).toBe("operator_review");
  });

  it("removing an effect is reported, with its finality", () => {
    const m = real();
    const a = comp(m, "mcp-agent");
    a.effects = a.effects.filter((e: M) => e.id !== "pay-broadcast");
    const r = run(m);
    expect(r.changes).toContain("effect mcp-agent/pay-broadcast: removed");
    expect(r.removedEffects).toEqual([
      {
        effect: "mcp-agent/pay-broadcast",
        finality: "external_irreversible",
        decision: "operator_review",
        rule: 7,
        componentRemoved: false,
      },
    ]);
  });

  it("removing a whole component removes and reaches its edges", () => {
    const m = real();
    m.components = m.components.filter((c: M) => c.id !== "payment-verifier");
    const r = run(m);
    expect(r.changes).toContain("component payment-verifier removed");
    expect(r.changes).toContain("payment-verifier consumes proofmeter.vault-events: removed");
  });
});

describe("R3/R4: safeHandling declarations are always validated", () => {
  const fakeHandling = {
    values: ["a"],
    evidence: [
      { file: "no/such/file.ts", symbol: "nope", role: "implementation" },
      { file: "no/such/file.test.ts", symbol: "nope", role: "test" },
    ],
  };

  it("R3: safeHandling evidence on a consumer of an unenumerated interface is checked against source", () => {
    const m = real();
    consumes(m, "provider-api", "proofmeter.vault-events").fieldsUsed = {
      x: {
        semantic: "s",
        meaning: 1,
        unit: "u",
        accepts: { enum: ["a"] },
        safeHandling: fakeHandling,
        evidence: [
          { file: "packages/shared/src/verify.ts", symbol: "verifyPayment", role: "implementation" },
        ],
      },
    };
    const codes = validateManifest(m, { readSource }).errors.map((e) => e.code);
    expect(codes).toContain("evidence_file_missing");
  });

  it("R4: safeHandling on a field without an enum constraint is rejected", () => {
    const m = real();
    const ts = consumes(m, "ops-indexer", TEL).fieldsUsed.ts;
    ts.accepts = { enum: ["x"] };
    ts.safeHandling = {
      values: ["x"],
      evidence: [
        { file: "packages/ops-indexer/src/indexer.ts", symbol: "ts", role: "implementation" },
        { file: "packages/ops-indexer/src/indexer.ts", symbol: "ts", role: "test" },
      ],
    };
    const codes = validateManifest(m, { readSource }).errors.map((e) => e.code);
    expect(codes).toContain("safe_handling_not_enum");
  });
});

describe("R5/R8: execution binding and provenance", () => {
  const FULL = "f9800c77d5467ed9d75ade6c1612fb0cc3b40ecb";
  // the CLI passes a git-backed resolver; this one knows exactly one commit
  const resolveCommit = (s: string) => (FULL.startsWith(s) && s.length >= 7 ? FULL : undefined);
  const rec = (m: M, commit: string) => ({
    kind: "backfill",
    migration: "none",
    subject: { commit, candidateDigest: manifestDigest(m) },
    dataset: { id: "d", snapshotSha256: "b".repeat(64) },
    rows: { processed: 1, failed: 0 },
    outcome: "succeeded",
    evidenceSha256: "c".repeat(64),
  });

  it("R5: a short --commit and a full-SHA record resolve to the same commit and bind", () => {
    const m = real();
    const r = run(m, { commit: FULL.slice(0, 7), resolveCommit, executions: [rec(m, FULL)] });
    expect(r.ok).toBe(true);
    expect(r.provenance.commit).toBe(FULL);
    expect(r.provenance.executions).toEqual({ bound: ["executions[0]"], stale: [] });
  });

  it("R5: a short record SHA binds to a full --commit", () => {
    const m = real();
    const r = run(m, { commit: FULL, resolveCommit, executions: [rec(m, FULL.slice(0, 10))] });
    expect(r.provenance.executions.bound).toEqual(["executions[0]"]);
  });

  it("R5: an unresolvable or ambiguous commit is invalid input, not silently stale", () => {
    const m = real();
    const r = run(m, { commit: "deadbee", resolveCommit, executions: [rec(m, FULL)] });
    expect(r.ok).toBe(false);
    expect(r.inputErrors.map((e) => e.code)).toContain("commit_unresolved");
  });

  it("R8: the report records base and candidate digests, commit and the execution binding", () => {
    const m = real();
    const r = run(m, { commit: FULL, resolveCommit, executions: [rec(m, "0000000")] });
    expect(r.provenance).toMatchObject({
      baseDigest: manifestDigest(real()),
      candidateDigest: manifestDigest(m),
      commit: FULL,
      evidenceChecked: true,
    });
    expect(r.provenance.executions.stale).toEqual(["executions[0]"]);
  });

  it("R8: the digest is over the validated manifest, so explicit defaults do not change it", () => {
    const m = real();
    const explicit = structuredClone(m);
    comp(explicit, "policy-vault").derives = []; // the schema default, written out
    expect(manifestDigest(explicit)).toBe(manifestDigest(m));
  });
});
