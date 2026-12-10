import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeImpact, type ImpactReport, type ManifestInput } from "../src/compat/index.js";

/**
 * M2 final remediation: R9 (undeclared fieldsSupplied is UNKNOWN), R11 (field removal is a compatibility
 * FAIL) and the Execution Evidence trust boundary (no execution record or observation completes a
 * migration or proves safe handling until Replay verifies it). Run against f6f9aa2 these fail.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const sourceWith =
  (overlay: Record<string, string> = {}) =>
  (p: string) => {
    const abs = resolve(repoRoot, p);
    const real = abs.startsWith(`${repoRoot}/`) && existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    return overlay[p] !== undefined ? `${real ?? ""}\n${overlay[p]}` : real;
  };
const real = () =>
  JSON.parse(readFileSync(resolve(here, "../compat/proofmeter.manifest.json"), "utf8")) as ManifestInput;
// biome-ignore lint/suspicious/noExplicitAny: scenario mutation of manifest JSON
type M = any;
const TEL = "proofmeter.telemetry.attempt";
const MD = "proofmeter.market-data";
const comp = (m: M, id: string) => m.components.find((c: M) => c.id === id);
const iface = (m: M, id: string) => m.interfaces.find((i: M) => i.id === id);
const bound = (m: M, id: string) => m.boundaries.find((b: M) => b.id === id);
const emits = (m: M, c: string, i: string) => comp(m, c).emits.find((e: M) => e.interface === i);
const consumes = (m: M, c: string, i: string) => comp(m, c).consumes.find((u: M) => u.interface === i);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const COMMIT = "f6f9aa2000000000000000000000000000000000";
const analyze = (base: M, candidate: M, readSource = sourceWith(), executions: unknown[] = []) =>
  analyzeImpact(base, candidate, { readSource, digest, commit: COMMIT, executions } as never);
const eff = (r: ImpactReport, id: string) => r.effects.find((x) => x.effect === id);
const party = (r: ImpactReport, c: string, role: string, i: string) =>
  r.parties.find((p) => p.component === c && p.role === role && p.interface === i);
const codes = (r: ImpactReport, c: string, role: string, i: string) =>
  party(r, c, role, i)?.reasons.map((x) => x.code) ?? [];

// ---------------------------------------------------------------- R9
describe("R9: omitted fieldsSupplied is UNKNOWN, never 'supplies nothing'", () => {
  // chainTs is supplied only by mcp-agent and used by ops-indexer (ops-disclosure: external_irreversible)
  const tighten = (m: M) => {
    iface(m, TEL).fields.chainTs.constraints = { min: 1 };
    return m;
  };

  it("declared supplier: PASS", () => {
    const r = analyze(real(), tighten(real()));
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("PASS");
  });

  it("explicit declaration without the field: FAIL, block", () => {
    const withoutChainTs = (m: M) => {
      const e = emits(m, "mcp-agent", TEL);
      e.fieldsSupplied = e.fieldsSupplied.filter((f: string) => f !== "chainTs");
      return m;
    };
    const r = analyze(withoutChainTs(real()), tighten(withoutChainTs(real())));
    expect(codes(r, "ops-indexer", "consumes", TEL)).toContain("field_not_supplied");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 1 });
  });

  it("explicit empty fieldsSupplied: the emitter FAILs and the consumer of its fields FAILs", () => {
    const m = real();
    emits(m, "mcp-agent", TEL).fieldsSupplied = [];
    const r = analyze(real(), m);
    expect(r.ok).toBe(true);
    expect(party(r, "mcp-agent", "emits", TEL)?.verdict).toBe("FAIL");
    expect(codes(r, "ops-indexer", "consumes", TEL)).toContain("field_not_supplied");
    expect(r.release.decision).toBe("block");
  });

  it("omitted fieldsSupplied: UNKNOWN on the consumer edge, operator_review on the irreversible effect", () => {
    const undeclared = (m: M) => {
      delete emits(m, "mcp-agent", TEL).fieldsSupplied;
      return m;
    };
    const r = analyze(undeclared(real()), tighten(undeclared(real())));
    expect(r.ok).toBe(true);
    const c = codes(r, "ops-indexer", "consumes", TEL);
    expect(c).toContain("field_supply_undeclared");
    expect(c).not.toContain("field_not_supplied");
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("UNKNOWN");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
  });
});

// ---------------------------------------------------------------- R11
describe("R11: removing a field a consumer uses is a compatibility FAIL, not invalid input", () => {
  /** provider-api stops emitting market-data `field` (interface and supply list updated consistently). */
  const removeMd = (m: M, field: string) => {
    delete iface(m, MD).fields[field];
    const e = emits(m, "provider-api", MD);
    e.fieldsSupplied = e.fieldsSupplied.filter((f: string) => f !== field);
    return m;
  };
  const unused = () => Object.keys(iface(real(), MD).fields).find((f) => f !== "resource") as string;

  it("removing a used field: FAIL on the consumer, rule 1 on its irreversible effect, release block", () => {
    const r = analyze(real(), removeMd(real(), "resource"));
    expect(r.ok).toBe(true);
    expect(r.changes).toContain(`interface ${MD}: field resource removed`);
    expect(party(r, "mcp-agent", "consumes", MD)).toMatchObject({ verdict: "FAIL" });
    expect(codes(r, "mcp-agent", "consumes", MD)).toContain("field_removed");
    expect(eff(r, "mcp-agent/tool-response")).toMatchObject({
      decision: "block",
      rule: 1,
      finality: "external_irreversible",
    });
    expect(r.release.decision).toBe("block");
    expect(r.release.causes.map((x) => x.effect)).toContain("mcp-agent/tool-response");
  });

  it("removing an unused field is not a FAIL", () => {
    const r = analyze(real(), removeMd(real(), unused()));
    expect(r.ok).toBe(true);
    expect(party(r, "mcp-agent", "consumes", MD)?.verdict).toBe("PASS");
    expect(r.release.decision).not.toBe("block");
  });

  it("every consumer using the removed field FAILs", () => {
    const second = (m: M) => {
      const u = structuredClone(consumes(m, "mcp-agent", MD));
      m.components.push({
        ...structuredClone(comp(m, "dashboard")),
        id: "md-reader",
        effects: [],
        consumes: [u],
      });
      return m;
    };
    const r = analyze(second(real()), removeMd(second(real()), "resource"));
    expect(r.ok).toBe(true);
    for (const c of ["mcp-agent", "md-reader"]) expect(party(r, c, "consumes", MD)?.verdict).toBe("FAIL");
  });

  it("structural errors stay invalid input", () => {
    const never = real();
    consumes(never, "mcp-agent", MD).fieldsUsed.neverDeclared = structuredClone(
      consumes(never, "mcp-agent", MD).fieldsUsed.resource,
    );
    expect(analyze(real(), never).ok).toBe(false);
    // the emitter still claims to supply the removed field: inconsistent declaration
    const inconsistent = real();
    delete iface(inconsistent, MD).fields.resource;
    const r = analyze(real(), inconsistent);
    expect(r.ok).toBe(false);
    expect(r.inputErrors.map((e) => e.code)).toContain("unknown_field");
  });
});

// ---------------------------------------------------------------- Execution Evidence trust boundary
describe("Execution Evidence: unverified records and observations never complete a migration", () => {
  const OVERLAY = {
    "packages/shared/src/node/telemetry-store.ts":
      "ALTER TABLE payment_attempts ADD COLUMN latency_ms INTEGER;\nUPDATE payment_attempts SET latency_ms = 0;",
    "packages/ops-indexer/src/indexer.ts": "const latency = r.latencyMs ?? null;",
  };
  const src = sourceWith(OVERLAY);
  /** latencyMs added, carried through T2/T3, used by ops-indexer: a required migration. */
  const candidate = (historical: "backfilled" | "null_for_historical") => {
    const m = real();
    iface(m, TEL).fields.latencyMs = {
      type: "int",
      optional: true,
      semantic: "attempt.provider_latency",
      meaning: 1,
      unit: "milliseconds",
    };
    emits(m, "provider-api", TEL).fieldsSupplied.push("latencyMs");
    for (const b of ["t1", "t2", "t3"]) bound(m, b).preserves.push("latencyMs");
    consumes(m, "ops-indexer", TEL).fieldsUsed.latencyMs = {
      semantic: "attempt.provider_latency",
      meaning: 1,
      unit: "milliseconds",
      missingHistorical: "allowed",
      evidence: [
        {
          file: "packages/ops-indexer/src/indexer.ts",
          symbol: "r.latencyMs ?? null",
          role: "implementation",
        },
      ],
    };
    const ev = (symbol: string) => [
      { file: "packages/shared/src/node/telemetry-store.ts", symbol, role: "implementation" as const },
    ];
    m.migrations = [
      {
        id: "telemetry-latency-ms",
        interface: TEL,
        field: "latencyMs",
        boundaries: ["t2", "t3"],
        historical,
        declaration: ev("ADD COLUMN latency_ms INTEGER"),
        ...(historical === "backfilled" ? { backfill: ev("UPDATE payment_attempts SET latency_ms") } : {}),
        roundTrip: { observation: "record->list latencyMs=42", sha256: "a".repeat(64) },
      },
    ];
    return m;
  };
  const candidateDigest = (m: M) => analyze(real(), m, src).provenance.candidateDigest as string;
  const backfillRun = (m: M, over: Record<string, unknown> = {}) => ({
    kind: "backfill",
    migration: "telemetry-latency-ms",
    subject: { commit: COMMIT, candidateDigest: candidateDigest(m) },
    dataset: { id: "payment_attempts@snapshot", snapshotSha256: "b".repeat(64) },
    rows: { processed: 1200, failed: 0 },
    outcome: "succeeded",
    evidenceSha256: "c".repeat(64),
    ...over,
  });
  const mig = (r: ImpactReport) => r.migrations.find((x) => x.field === "latencyMs");
  const migCodes = (r: ImpactReport) => mig(r)?.reasons.map((x) => x.code) ?? [];

  it("an unverified round-trip observation does not complete a null_for_historical migration", () => {
    const r = analyze(real(), candidate("null_for_historical"), src);
    expect(r.ok).toBe(true);
    expect(mig(r)).toMatchObject({ requirement: "required", status: "open" });
    expect(migCodes(r)).toContain("round_trip_unverified");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
    expect(r.release.decision).toBe("block");
  });

  it("a well-formed, correctly bound, successful backfill record is still unverified: open, block", () => {
    const m = candidate("backfilled");
    const r = analyze(real(), m, src, [backfillRun(m)]);
    expect(r.ok).toBe(true);
    expect(r.provenance.executions.bound).toEqual(["executions[0]"]);
    expect(mig(r)?.status).toBe("open");
    expect(migCodes(r)).toContain("execution_unverified");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("a forged verified: true is rejected, not trusted", () => {
    const m = candidate("backfilled");
    const r = analyze(real(), m, src, [{ ...backfillRun(m), verified: true }]);
    expect(r.ok).toBe(false);
    expect(r.release.decision).toBe("block");
  });

  it("a wrong evidenceSha256 is treated exactly like a right one: neither establishes trust", () => {
    const m = candidate("backfilled");
    const right = analyze(real(), m, src, [backfillRun(m)]);
    const wrong = analyze(real(), m, src, [backfillRun(m, { evidenceSha256: "0".repeat(64) })]);
    expect(mig(right)?.status).toBe("open");
    expect(mig(wrong)?.status).toBe("open");
  });

  it("a zero-row backfill is not a successful backfill", () => {
    const m = candidate("backfilled");
    const r = analyze(real(), m, src, [backfillRun(m, { rows: { processed: 0, failed: 0 } })]);
    expect(mig(r)?.status).toBe("open");
    expect(migCodes(r)).toContain("backfill_zero_rows");
  });
});

describe("Execution Evidence: conformance runs never prove safe handling in M2", () => {
  const DASH = "apps/dashboard/src/blocks.tsx";
  const DASH_TEST = "apps/dashboard/test/blocks.test.ts";
  const TEST_NAME = "renders a refunded timeline entry as neutral";
  const src = sourceWith({
    [DASH]: 'refunded: { label: "Refunded", tone: "neutral" },',
    [DASH_TEST]: `it("${TEST_NAME}"`,
  });
  const F = "timeline.entries[].outcome";
  const m = () => {
    const x = real();
    iface(x, "proofmeter.ops-api").fields[F].constraints.enum.push("refunded");
    const cf = consumes(x, "dashboard", "proofmeter.ops-api").fieldsUsed[F];
    cf.accepts.enum.push("refunded");
    cf.safeHandling = {
      values: ["refunded"],
      evidence: [
        { file: DASH, symbol: 'refunded: { label: "Refunded"', role: "implementation" },
        { file: DASH_TEST, symbol: TEST_NAME, role: "test" },
      ],
    };
    return x;
  };
  const run = (name: string) => {
    const x = m();
    const cd = analyze(real(), x, src).provenance.candidateDigest as string;
    return analyze(real(), x, src, [
      {
        kind: "conformance",
        consumer: "dashboard",
        interface: "proofmeter.ops-api",
        field: F,
        test: { file: DASH_TEST, name },
        subject: { commit: COMMIT, candidateDigest: cd },
        outcome: "passed",
        assertions: [{ value: "refunded", passed: true }],
        evidenceSha256: "d".repeat(64),
      },
    ]);
  };
  const dash = (r: ImpactReport) => party(r, "dashboard", "consumes", "proofmeter.ops-api");

  it("a passing, bound, exactly named run is unverified: UNKNOWN, operator_review", () => {
    const r = run(TEST_NAME);
    expect(dash(r)?.verdict).toBe("UNKNOWN");
    expect(dash(r)?.reasons.map((x) => x.code)).toContain("conformance_unverified");
    expect(r.effects.find((e) => e.effect === "dashboard/revoke-session")?.decision).toBe("operator_review");
  });

  it("a test name that only contains the declared name does not match", () => {
    const r = run(`${TEST_NAME} (and something else)`);
    expect(dash(r)?.verdict).toBe("UNKNOWN");
    expect(dash(r)?.reasons.map((x) => x.code)).toContain("enum_handling_unverified");
    expect(dash(r)?.reasons.map((x) => x.code)).not.toContain("conformance_unverified");
  });
});

// ---------------------------------------------------------------- final review HIGH
describe("A named FAIL is not masked by an untraceable change to the same interface", () => {
  const OPS = "proofmeter.ops-api";
  const USED = "overview.network.chainId"; // used by dashboard, whose revoke-session is external_irreversible
  const removeUsed = (m: M) => {
    delete iface(m, OPS).fields[USED];
    const e = emits(m, "ops-indexer", OPS);
    e.fieldsSupplied = e.fieldsSupplied.filter((f: string) => f !== USED);
    return m;
  };
  const changeUsedMeaning = (m: M) => {
    iface(m, OPS).fields[USED].meaning += 1;
    return m;
  };
  /** A consistent upstream upgrade (field and its consumer contract) that reaches ops-api via T4: ops-api becomes "*". */
  const upstreamBump = (m: M) => {
    iface(m, TEL).fields.ts.meaning += 1;
    consumes(m, "ops-indexer", TEL).fieldsUsed.ts.meaning += 1;
    return m;
  };
  const dash = (r: ImpactReport) => party(r, "dashboard", "consumes", OPS);

  for (const [name, change, code] of [
    ["removal", removeUsed, "field_removed"],
    ["semantic change", changeUsedMeaning, "semantic_mismatch"],
  ] as const) {
    it(`${name} of a used field alone: FAIL, block`, () => {
      const r = analyze(real(), change(real()));
      expect(dash(r)?.verdict).toBe("FAIL");
      expect(r.release.decision).toBe("block");
    });

    it(`${name} bundled with an upstream change that makes ${OPS} "*": still FAIL, still block`, () => {
      const r = analyze(real(), upstreamBump(change(real())));
      expect(r.ok).toBe(true);
      expect(r.affectedInterfaces.find((a) => a.interface === OPS)?.fields).toBe("*");
      const codes = dash(r)?.reasons.map((x) => x.code) ?? [];
      expect(codes).toContain(code);
      expect(codes).toContain("derivation_mapping_undeclared"); // the UNKNOWN is still reported
      expect(dash(r)?.verdict).toBe("FAIL");
      expect(eff(r, "dashboard/revoke-session")).toMatchObject({ decision: "block", rule: 1 });
      expect(r.release.decision).toBe("block");
    });
  }
});
