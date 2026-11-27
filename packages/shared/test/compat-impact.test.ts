import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeImpact, type ImpactReport, type ManifestInput } from "../src/compat/index.js";
import { manifestDigest, sha256Hex } from "../src/node/digest.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
/**
 * Source of the candidate commit: the real tree, plus text a hypothetical change would add. Evidence is
 * still checked; a scenario only passes evidence it declares in its overlay.
 */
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
const comp = (m: M, id: string) => m.components.find((c: M) => c.id === id);
const iface = (m: M, id: string) => m.interfaces.find((i: M) => i.id === id);
const bound = (m: M, id: string) => m.boundaries.find((b: M) => b.id === id);
const emits = (m: M, c: string, i: string) => comp(m, c).emits.find((e: M) => e.interface === i);
const consumes = (m: M, c: string, i: string) => comp(m, c).consumes.find((u: M) => u.interface === i);

const OVERLAY = {
  "packages/shared/src/node/telemetry-store.ts":
    "ALTER TABLE payment_attempts ADD COLUMN latency_ms INTEGER;",
  "packages/ops-indexer/src/indexer.ts": "const latency = r.latencyMs ?? null;",
};
const MIGRATION_EVIDENCE = [
  {
    file: "packages/shared/src/node/telemetry-store.ts",
    symbol: "ADD COLUMN latency_ms INTEGER",
    role: "implementation",
  },
];

/** provider-api adds an optional (or required) latencyMs to payment_attempts; T1's schema keeps it. */
function addLatency(m: M, required = false): M {
  iface(m, TEL).fields.latencyMs = {
    type: "int",
    optional: !required,
    semantic: "attempt.provider_latency",
    meaning: 1,
    unit: "milliseconds",
    constraints: { min: 0 },
  };
  emits(m, "provider-api", TEL).fieldsSupplied.push("latencyMs");
  bound(m, "t1").preserves.push("latencyMs");
  return m;
}
/** The T2 column and the T3 map, declared as a migration. */
function migrateT2T3(m: M, roundTrip = true): M {
  bound(m, "t2").preserves.push("latencyMs");
  bound(m, "t3").preserves.push("latencyMs");
  m.migrations = [
    {
      id: "telemetry-latency-ms",
      interface: TEL,
      field: "latencyMs",
      boundaries: ["t2", "t3"],
      historical: "null_for_historical",
      declaration: MIGRATION_EVIDENCE,
      ...(roundTrip
        ? { roundTrip: { observation: "record->list latencyMs=42 round-trip", sha256: "a".repeat(64) } }
        : {}),
    },
  ];
  return m;
}
function indexerUsesLatency(m: M): M {
  consumes(m, "ops-indexer", TEL).fieldsUsed.latencyMs = {
    semantic: "attempt.provider_latency",
    meaning: 1,
    unit: "milliseconds",
    missingHistorical: "allowed",
    evidence: [
      { file: "packages/ops-indexer/src/indexer.ts", symbol: "r.latencyMs ?? null", role: "implementation" },
    ],
  };
  return m;
}
const bumpVersion = (m: M, id: string, emitter: string) => {
  iface(m, id).version = "1.1";
  emits(m, emitter, id).version = "1.1";
  return m;
};

const COMMIT = "5ffa640abc";
const H = (c: string) => c.repeat(64);
const run = (candidate: M, readSource = sourceWith(OVERLAY), executions: unknown[] = []) =>
  executions.length > 0
    ? analyzeImpact(real(), candidate, { readSource, commit: COMMIT, executions, digest: sha256Hex })
    : runPlain(candidate, readSource);
const runPlain = (candidate: M, readSource = sourceWith(OVERLAY)) =>
  analyzeImpact(real(), candidate, { readSource });
const eff = (r: ImpactReport, id: string) => {
  const e = r.effects.find((x) => x.effect === id);
  if (!e) throw new Error(`effect ${id} not reached; reached: ${r.effects.map((x) => x.effect).join(", ")}`);
  return e;
};
const party = (r: ImpactReport, c: string, role: string, i: string) =>
  r.parties.find((p) => p.component === c && p.role === role && p.interface === i);

describe("impact: no change", () => {
  it("the real manifest against itself reaches nothing and allows", () => {
    const r = run(real());
    expect(r.ok).toBe(true);
    expect(r.changes).toEqual([]);
    expect(r.effects).toEqual([]);
    expect(r.unreachedEffects).toHaveLength(19); // 17 + the two H6 disagreement-row effects
    expect(r.release).toEqual({ decision: "allow", causes: [] });
  });
});

describe("impact: latencyMs (rev 5 §5 demonstration)", () => {
  const r = run(addLatency(real()));

  it("1. optional latencyMs added by provider-api: first loss at T2", () => {
    expect(r.ok).toBe(true);
    expect(r.boundaries.map((b) => `${b.boundary}:${b.label}`)).toEqual([
      "t1:preserved",
      "t2:first_loss@t2",
      "t3:unavailable_upstream(first_loss@t2)",
      "t4:unavailable_upstream(first_loss@t2)",
    ]);
    const p = party(r, "provider-api", "emits", TEL);
    expect(p?.verdict).toBe("PASS");
    expect(p?.dispositions.map((d) => d.label)).toEqual(["first_loss@t2"]);
    expect(party(r, "ops-indexer", "consumes", TEL)?.dispositions.map((d) => d.label)).toEqual([
      "unavailable_upstream(first_loss@t2)",
    ]);
    expect(r.migrations).toEqual([
      expect.objectContaining({
        field: "latencyMs",
        requirement: "optional",
        status: "not_declared",
        users: [],
      }),
    ]);
    expect(eff(r, "provider-api/telemetry-row")).toMatchObject({ decision: "allow_with_notice", rule: 5 });
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "allow_with_notice", rule: 5 });
    expect(r.release.decision).toBe("allow_with_notice");
    expect(r.release.causes).toEqual([
      { effect: "ops-indexer/ops-disclosure", rule: 5 },
      { effect: "provider-api/telemetry-row", rule: 5 },
    ]);
  });

  it("4. the Dashboard does not use latencyMs: listed as not reached, no Dashboard migration", () => {
    const d = party(r, "dashboard", "consumes", "proofmeter.ops-api");
    expect(d).toMatchObject({ reached: false, verdict: "PASS" });
    expect(d?.dispositions.map((x) => x.label)).toEqual(["unavailable_upstream(first_loss@t2)"]);
    expect(r.migrations.every((x) => !x.users.includes("dashboard"))).toBe(true);
    expect(r.affectedInterfaces.map((a) => a.interface)).toEqual([TEL]);
    expect(r.unreachedEffects).toContain("dashboard/revoke-session");
  });

  it("9. unrelated effects are not reached and do not influence the release decision", () => {
    expect(r.effects.map((e) => e.effect)).toEqual([
      "mcp-agent/telemetry-row",
      "ops-indexer/ops-disclosure",
      "provider-api/telemetry-row",
    ]);
    for (const id of [
      "mcp-agent/pay-broadcast",
      "session-signer/sign-transaction",
      "provider-api/data-delivery",
      "owner/create-session",
      "ops-indexer/index-rows",
    ])
      expect(r.unreachedEffects).toContain(id);
    // standing M1 warnings on unreached paths (vault-events, registry, ...) produce no UNKNOWN here
    expect(r.unknowns).toEqual([]);
  });

  it("10. multiple emitters of payment_attempts are evaluated independently", () => {
    expect(party(r, "mcp-agent", "emits", TEL)).toMatchObject({ verdict: "PASS", dispositions: [] });
    expect(eff(r, "mcp-agent/telemetry-row")).toMatchObject({ decision: "allow", rule: 6 });
    expect(eff(r, "provider-api/telemetry-row")).toMatchObject({ decision: "allow_with_notice", rule: 5 });
  });

  it("is deterministic", () => {
    expect(JSON.stringify(run(addLatency(real())))).toBe(JSON.stringify(r));
  });
});

describe("impact: migrations and projection", () => {
  it("2. a T2/T3 migration preserves latencyMs through T3; 3. T4 is projection_dropped", () => {
    const r = run(migrateT2T3(addLatency(real())));
    expect(r.boundaries.map((b) => `${b.boundary}:${b.label}`)).toEqual([
      "t1:preserved",
      "t2:preserved",
      "t3:preserved",
      "t4:projection_dropped@t4",
    ]);
    expect(party(r, "ops-indexer", "consumes", TEL)?.dispositions[0]?.label).toBe("projection_dropped@t4");
    expect(party(r, "dashboard", "consumes", "proofmeter.ops-api")?.dispositions[0]?.label).toBe(
      "unavailable_upstream(projection_dropped@t4)",
    );
    // trust boundary: the round-trip observation is unverified until M3, so the (optional) migration stays open
    expect(r.migrations[0]).toMatchObject({ requirement: "optional", status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("round_trip_unverified");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "allow_with_notice", rule: 5 });
  });

  it("a used field lost at T2: FAIL (rule 1) and a required, open migration", () => {
    const r = run(indexerUsesLatency(addLatency(real())));
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toContain(
      "field_unavailable",
    );
    expect(r.migrations[0]).toMatchObject({
      requirement: "required",
      status: "open",
      users: ["ops-indexer"],
    });
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 1 });
  });

  it("migration declared but no round-trip observation: open, block by rule 2", () => {
    const r = run(indexerUsesLatency(migrateT2T3(addLatency(real()), false)));
    expect(party(r, "ops-indexer", "consumes", TEL)?.verdict).toBe("PASS");
    expect(r.migrations[0]).toMatchObject({ requirement: "required", status: "open" });
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("a round-trip observation is unverified in M2: the required migration stays open and blocks", () => {
    const r = run(indexerUsesLatency(migrateT2T3(addLatency(real()))));
    expect(r.migrations[0]).toMatchObject({ requirement: "required", status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toEqual(["historical_rows", "round_trip_unverified"]);
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("null_for_historical without missingHistorical: allowed keeps the migration open", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    delete consumes(m, "ops-indexer", TEL).fieldsUsed.latencyMs.missingHistorical;
    const r = run(m);
    expect(r.ok).toBe(true);
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("null_for_historical_not_permitted");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("null_for_historical where one of two using consumers is not permitted stays open", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    // a second consumer of payment_attempts at T3 that uses latencyMs without missingHistorical: allowed
    m.components.push({
      id: "latency-report",
      version: "0.3.0",
      kind: "offchain",
      package: "packages/ops-indexer",
      evidence: [
        {
          file: "packages/ops-indexer/src/indexer.ts",
          symbol: "r.latencyMs ?? null",
          role: "implementation",
        },
      ],
      consumes: [
        {
          interface: TEL,
          range: "^1.0",
          via: "t3",
          unknownFields: "ignore",
          fieldsUsed: {
            latencyMs: {
              semantic: "attempt.provider_latency",
              meaning: 1,
              unit: "milliseconds",
              evidence: [
                {
                  file: "packages/ops-indexer/src/indexer.ts",
                  symbol: "r.latencyMs ?? null",
                  role: "implementation",
                },
              ],
            },
          },
          evidence: [
            {
              file: "packages/ops-indexer/src/indexer.ts",
              symbol: "r.latencyMs ?? null",
              role: "implementation",
            },
          ],
        },
      ],
    });
    const r = run(m);
    expect(r.ok).toBe(true);
    expect(r.migrations[0]).toMatchObject({ status: "open", users: ["latency-report", "ops-indexer"] });
    expect(r.migrations[0]?.reasons.map((x) => x.message).join()).toMatch(/latency-report/);
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("missingHistorical: allowed whose evidence is not in source is rejected as input", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    const r = run(
      m,
      sourceWith({
        "packages/shared/src/node/telemetry-store.ts": OVERLAY["packages/shared/src/node/telemetry-store.ts"],
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.inputErrors.map((e) => e.code)).toContain("evidence_symbol_missing");
  });

  it("no historical-data decision keeps a required migration open", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    delete m.migrations[0].historical;
    const r = run(m);
    expect(r.migrations[0]).toMatchObject({ requirement: "required", status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("historical_undecided");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("backfilled without backfill evidence stays open", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    m.migrations[0].historical = "backfilled";
    const r = run(m);
    expect(r.migrations[0]).toMatchObject({ status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("backfill_unevidenced");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("backfilled with evidence missing from source is rejected as input", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    m.migrations[0].historical = "backfilled";
    m.migrations[0].backfill = [
      {
        file: "packages/shared/src/node/telemetry-store.ts",
        symbol: "UPDATE payment_attempts SET latency_ms",
        role: "implementation",
      },
    ];
    expect(run(m).inputErrors.map((e) => e.code)).toContain("evidence_symbol_missing");
  });

  const backfilled = () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    m.migrations[0].historical = "backfilled";
    m.migrations[0].backfill = [
      {
        file: "packages/shared/src/node/telemetry-store.ts",
        symbol: "UPDATE payment_attempts SET latency_ms",
        role: "implementation",
      },
    ];
    return m;
  };
  const backfillSrc = sourceWith({
    ...OVERLAY,
    "packages/shared/src/node/telemetry-store.ts": `${OVERLAY["packages/shared/src/node/telemetry-store.ts"]}\nUPDATE payment_attempts SET latency_ms = 0;`,
  });
  const backfillRun = (m: M, over: Record<string, unknown> = {}) => ({
    kind: "backfill",
    migration: "telemetry-latency-ms",
    subject: { commit: COMMIT, candidateDigest: manifestDigest(m) },
    dataset: { id: "payment_attempts@aevum-testnet", snapshotSha256: H("b") },
    rows: { processed: 1200, failed: 0 },
    outcome: "succeeded",
    evidenceSha256: H("c"),
    ...over,
  });

  it("A1. backfill implementation exists but no execution record: open", () => {
    const r = run(backfilled(), backfillSrc);
    expect(r.migrations[0]).toMatchObject({ requirement: "required", status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("backfill_not_executed");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("A1. a failed or partial backfill execution keeps it open", () => {
    const m = backfilled();
    for (const over of [
      { outcome: "failed" },
      { outcome: "partial" },
      { rows: { processed: 1200, failed: 3 } },
    ]) {
      const r = run(m, backfillSrc, [backfillRun(m, over)]);
      expect(r.migrations[0]?.status).toBe("open");
      expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("backfill_not_executed");
    }
  });

  it("A2. complete backfill execution evidence bound to the candidate is still unverified: open, block", () => {
    const m = backfilled();
    const r = run(m, backfillSrc, [backfillRun(m)]);
    expect(r.provenance.executions.bound).toEqual(["executions[0]"]);
    expect(r.migrations[0]).toMatchObject({ requirement: "required", status: "open" });
    const c = r.migrations[0]?.reasons.map((x) => x.code);
    expect(c).toContain("execution_unverified");
    expect(c).not.toContain("backfill_not_executed");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 2 });
  });

  it("A5. changing the candidate or the commit makes a backfill record stale", () => {
    const m = backfilled();
    const rec = backfillRun(m);
    const changed = backfilled();
    iface(changed, TEL).fields.latencyMs.constraints.max = 60000;
    const r = run(changed, backfillSrc, [rec]);
    expect(r.migrations[0]?.status).toBe("open");
    expect(r.migrations[0]?.reasons.map((x) => x.message).join()).toMatch(/stale records: executions\[0\]/);
    const otherCommit = analyzeImpact(real(), m, {
      digest: sha256Hex,
      readSource: backfillSrc,
      commit: "deadbeef",
      executions: [rec],
    });
    expect(otherCommit.migrations[0]?.status).toBe("open");
  });

  it("a malformed execution record is rejected as input", () => {
    const m = backfilled();
    const r = run(m, backfillSrc, [{ ...backfillRun(m), rows: { processed: -1, failed: 0 } }]);
    expect(r.ok).toBe(false);
  });

  it("backfill evidence on a null_for_historical migration is rejected as input", () => {
    const m = indexerUsesLatency(migrateT2T3(addLatency(real())));
    m.migrations[0].backfill = MIGRATION_EVIDENCE;
    expect(run(m).inputErrors.map((e) => e.code)).toContain("unexpected_backfill");
  });

  it("a migration is never complete when evidence is unchecked", () => {
    const r = analyzeImpact(real(), indexerUsesLatency(migrateT2T3(addLatency(real()))));
    expect(r.migrations[0]).toMatchObject({ status: "open" });
    expect(r.migrations[0]?.reasons.map((x) => x.code)).toContain("evidence_unchecked");
  });
});

describe("impact: FAIL and UNKNOWN", () => {
  it("5. required latencyMs missing from mcp-agent blocks its telemetry row only", () => {
    const r = run(addLatency(real(), true));
    expect(r.ok).toBe(true);
    expect(party(r, "mcp-agent", "emits", TEL)).toMatchObject({ verdict: "FAIL" });
    expect(eff(r, "mcp-agent/telemetry-row")).toMatchObject({ decision: "block", rule: 1 });
    expect(eff(r, "provider-api/telemetry-row")).toMatchObject({ decision: "allow_with_notice", rule: 5 });
    expect(r.unreachedEffects).toContain("mcp-agent/pay-broadcast");
    expect(r.release).toEqual({
      decision: "block",
      causes: [{ effect: "mcp-agent/telemetry-row", rule: 1 }],
    });
  });

  it("6. an UNKNOWN prerequisite of an irreversible effect needs operator review", () => {
    const r = run(bumpVersion(real(), "proofmeter.vault-events", "policy-vault"));
    expect(party(r, "payment-verifier", "consumes", "proofmeter.vault-events")?.verdict).toBe("UNKNOWN");
    expect(eff(r, "provider-api/data-delivery")).toMatchObject({ decision: "operator_review", rule: 3 });
    expect(eff(r, "mcp-agent/tool-response")).toMatchObject({ decision: "operator_review", rule: 3 });
    // the same UNKNOWN on a local effect is only a notice
    expect(eff(r, "mcp-agent/audit-row")).toMatchObject({ decision: "allow_with_notice", rule: 4 });
    expect(eff(r, "ops-indexer/index-rows")).toMatchObject({ decision: "allow_with_notice", rule: 4 });
    expect(r.release.decision).toBe("operator_review");
    const u = r.unknowns.find((x) => x.code === "fields_not_enumerated");
    expect(u?.consequence).toMatch(/UNKNOWN/);
    expect(u?.affects).toContain("provider-api/data-delivery");
    // paths not reached by this change are not evaluated
    expect(r.unreachedEffects).toContain("mcp-agent/telemetry-row");
  });

  it("7. a missing consumer contract is UNKNOWN, never PASS", () => {
    const m = real();
    delete consumes(m, "ops-indexer", TEL).fieldsUsed;
    const r = run(m);
    const p = party(r, "ops-indexer", "consumes", TEL);
    expect(p?.verdict).toBe("UNKNOWN");
    expect(p?.reasons.map((x) => x.warning)).toContain("consumer_contract_missing");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
    expect(r.effects.map((e) => e.effect)).toEqual(["ops-indexer/ops-disclosure"]);
  });

  it("8. an unknown enum value under ignore_unknown is UNKNOWN without an explicit semantic fallback", () => {
    const widen = (m: M) => {
      iface(m, "proofmeter.ops-api").fields["timeline.entries[].outcome"].constraints.enum.push("refunded");
      return m;
    };
    const r = run(widen(real()));
    const d = party(r, "dashboard", "consumes", "proofmeter.ops-api");
    expect(d?.verdict).toBe("UNKNOWN");
    expect(d?.reasons.map((x) => x.code)).toEqual(["enum_no_semantic_fallback"]);
    expect(eff(r, "dashboard/revoke-session")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  const DASH = "apps/dashboard/src/blocks.tsx";
  const DASH_TEST = "apps/dashboard/test/blocks.test.ts";
  const ENUM_OVERLAY = {
    ...OVERLAY,
    [DASH]: 'refunded: { label: "Refunded", tone: "neutral" },',
    [DASH_TEST]: 'it("renders a refunded timeline entry as neutral", () => {});',
  };
  const widenOutcome = (m: M) => {
    iface(m, "proofmeter.ops-api").fields["timeline.entries[].outcome"].constraints.enum.push("refunded");
    return m;
  };
  const dashField = (m: M) =>
    consumes(m, "dashboard", "proofmeter.ops-api").fieldsUsed["timeline.entries[].outcome"];
  const handling = (withTest: boolean) => ({
    values: ["refunded"],
    evidence: [
      { file: DASH, symbol: 'refunded: { label: "Refunded"', role: "implementation" },
      ...(withTest ? [{ file: DASH_TEST, symbol: "renders a refunded timeline entry", role: "test" }] : []),
    ],
  });

  it("accepts.enum alone is syntactic acceptance: still UNKNOWN", () => {
    const m = widenOutcome(real());
    dashField(m).accepts.enum.push("refunded");
    const r = run(m, sourceWith(ENUM_OVERLAY));
    const d = party(r, "dashboard", "consumes", "proofmeter.ops-api");
    expect(d?.verdict).toBe("UNKNOWN");
    expect(d?.reasons.map((x) => x.code)).toEqual(["enum_accepted_not_handled"]);
    expect(eff(r, "dashboard/revoke-session")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("safeHandling without a conformance test is rejected as input", () => {
    const m = widenOutcome(real());
    dashField(m).accepts.enum.push("refunded");
    dashField(m).safeHandling = handling(false);
    const r = run(m, sourceWith(ENUM_OVERLAY));
    expect(r.ok).toBe(false);
    expect(r.inputErrors.map((e) => e.message).join()).toMatch(/conformance test/);
  });

  it("safeHandling whose evidence is not in source is rejected as input", () => {
    const m = widenOutcome(real());
    dashField(m).accepts.enum.push("refunded");
    dashField(m).safeHandling = handling(true);
    const r = run(m); // overlay without the dashboard handling code
    expect(r.ok).toBe(false);
    expect(r.inputErrors.map((e) => e.code)).toContain("evidence_symbol_missing");
  });

  it("safeHandling for a value outside accepts.enum is rejected as input", () => {
    const m = widenOutcome(real());
    dashField(m).safeHandling = handling(true);
    expect(run(m, sourceWith(ENUM_OVERLAY)).inputErrors.map((e) => e.code)).toContain(
      "safe_handling_not_accepted",
    );
  });

  it("safeHandling with checked evidence is unchecked without source: UNKNOWN", () => {
    const m = widenOutcome(real());
    dashField(m).accepts.enum.push("refunded");
    dashField(m).safeHandling = handling(true);
    const r = analyzeImpact(real(), m);
    expect(party(r, "dashboard", "consumes", "proofmeter.ops-api")?.verdict).toBe("UNKNOWN");
  });

  const handledCandidate = () => {
    const m = widenOutcome(real());
    dashField(m).accepts.enum.push("refunded");
    dashField(m).safeHandling = handling(true);
    return m;
  };
  const conformanceRun = (m: M, over: Record<string, unknown> = {}) => ({
    kind: "conformance",
    consumer: "dashboard",
    interface: "proofmeter.ops-api",
    field: "timeline.entries[].outcome",
    test: { file: DASH_TEST, name: "renders a refunded timeline entry as neutral" },
    subject: { commit: COMMIT, candidateDigest: manifestDigest(m) },
    outcome: "passed",
    assertions: [{ value: "refunded", passed: true }],
    evidenceSha256: H("d"),
    ...over,
  });
  const dashVerdict = (r: ImpactReport) => party(r, "dashboard", "consumes", "proofmeter.ops-api");

  it("A3. a declared conformance test that has not run is UNKNOWN", () => {
    const r = run(handledCandidate(), sourceWith(ENUM_OVERLAY));
    expect(r.ok).toBe(true);
    expect(dashVerdict(r)?.verdict).toBe("UNKNOWN");
    expect(dashVerdict(r)?.reasons.map((x) => x.code)).toEqual(["enum_handling_unverified"]);
    expect(eff(r, "dashboard/revoke-session")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("A3. a failed run, a failed assertion, an uncovered value or another test is UNKNOWN", () => {
    const m = handledCandidate();
    for (const over of [
      { outcome: "failed" },
      { assertions: [{ value: "refunded", passed: false }] },
      { assertions: [{ value: "success", passed: true }] },
      { test: { file: DASH_TEST, name: "some other test" } },
      { consumer: "ops-indexer" },
    ])
      expect(dashVerdict(run(m, sourceWith(ENUM_OVERLAY), [conformanceRun(m, over)]))?.verdict).toBe(
        "UNKNOWN",
      );
  });

  it("A4. a passing conformance run of the declared test is unverified in M2: UNKNOWN, not PASS", () => {
    const m = handledCandidate();
    const exact = conformanceRun(m, { test: { file: DASH_TEST, name: "renders a refunded timeline entry" } });
    const r = run(m, sourceWith(ENUM_OVERLAY), [exact]);
    expect(r.ok).toBe(true);
    expect(dashVerdict(r)?.verdict).toBe("UNKNOWN");
    expect(dashVerdict(r)?.reasons.map((x) => x.code)).toEqual(["conformance_unverified"]);
    expect(eff(r, "dashboard/revoke-session")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("A5. changing the candidate or the commit makes a conformance run stale: UNKNOWN", () => {
    const m = handledCandidate();
    const rec = conformanceRun(m);
    const changed = handledCandidate();
    dashField(changed).safeHandling.evidence[0].symbol = 'refunded: { label: "Refunded", tone';
    const r = run(changed, sourceWith(ENUM_OVERLAY), [rec]);
    expect(dashVerdict(r)?.verdict).toBe("UNKNOWN");
    expect(dashVerdict(r)?.reasons[0]?.message).toMatch(/stale records/);
    const other = analyzeImpact(real(), m, {
      digest: sha256Hex,
      readSource: sourceWith(ENUM_OVERLAY),
      commit: "deadbeef",
      executions: [rec],
    });
    expect(dashVerdict(other)?.verdict).toBe("UNKNOWN");
  });

  it("reject_unknown with the value accepted but not handled is UNKNOWN; not accepted stays FAIL", () => {
    const m = real();
    iface(m, TEL).fields.outcome.constraints.enum.push("refunded");
    consumes(m, "ops-indexer", TEL).fieldsUsed.outcome.accepts.enum.push("refunded");
    const r = run(m);
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toEqual([
      "enum_accepted_not_handled",
    ]);
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("reject_unknown on a widened enum is FAIL", () => {
    const m = real();
    iface(m, TEL).fields.outcome.constraints.enum.push("refunded");
    const r = run(m);
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toContain("enum_rejected");
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "block", rule: 1 });
  });

  it("a unit change on a used field is a semantic FAIL even though the type is unchanged", () => {
    const m = real();
    iface(m, TEL).fields.ts.unit = "unix_milliseconds(wall)";
    const r = run(m);
    expect(party(r, "ops-indexer", "consumes", TEL)?.reasons.map((x) => x.code)).toContain(
      "semantic_mismatch",
    );
    expect(r.release.decision).toBe("block");
  });

  it("unchecked evidence makes every reached prerequisite UNKNOWN", () => {
    const r = analyzeImpact(real(), addLatency(real()));
    expect(eff(r, "provider-api/telemetry-row")).toMatchObject({ decision: "allow_with_notice", rule: 4 });
    expect(eff(r, "ops-indexer/ops-disclosure")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("an invalid candidate is not evaluated and cannot be released", () => {
    const m = real();
    comp(m, "dashboard").effects[0].prerequisites.push("no.such.interface");
    const r = run(m);
    expect(r.ok).toBe(false);
    expect(r.inputErrors[0]?.code).toBe("unknown_interface");
    expect(r.release.decision).toBe("block");
  });
});

describe("impact: compensation and release ordering", () => {
  it("11. compensation never reduces the finality requirement", () => {
    const r = run(bumpVersion(real(), "proofmeter.vault-calls", "policy-vault"));
    for (const id of [
      "owner/set-owner-cap",
      "owner/set-velocity",
      "owner/create-session",
      "dashboard/revoke-session",
    ]) {
      const e = eff(r, id);
      expect(e).toMatchObject({ recovery: "compensatable", finality: "external_irreversible" });
      expect(e).toMatchObject({ decision: "operator_review", rule: 3 });
      expect(e.compensationScope).toBeDefined();
    }
    expect(eff(r, "owner/set-owner-cap").limits?.length).toBeGreaterThan(0);

    // even a full state_restoration scope does not lower it
    const m = bumpVersion(real(), "proofmeter.vault-calls", "policy-vault");
    const so = comp(m, "owner").effects.find((e: M) => e.id === "set-owner-cap");
    so.compensationScope = "state_restoration";
    delete so.limits;
    expect(eff(run(m), "owner/set-owner-cap")).toMatchObject({ decision: "operator_review", rule: 3 });
  });

  it("12. the release decision is the highest-ranked reached effect and lists only those effects", () => {
    const m = bumpVersion(addLatency(real(), true), "proofmeter.vault-events", "policy-vault");
    const r = run(m);
    const decisions = new Set(r.effects.map((e) => e.decision));
    expect(decisions).toEqual(new Set(["block", "operator_review", "allow_with_notice"]));
    expect(r.release).toEqual({
      decision: "block",
      causes: [{ effect: "mcp-agent/telemetry-row", rule: 1 }],
    });
  });
});
