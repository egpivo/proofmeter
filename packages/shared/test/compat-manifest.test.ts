import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ManifestInput,
  rangeAccepts,
  validateManifest,
  WARNING_CONSEQUENCE,
} from "../src/compat/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const readSource = (p: string) => {
  const abs = resolve(repoRoot, p);
  return abs.startsWith(`${repoRoot}/`) && existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
};
const realManifest = () =>
  JSON.parse(readFileSync(resolve(here, "../compat/proofmeter.manifest.json"), "utf8")) as ManifestInput;

// ------------------------------------------------------------------ minimal synthetic fixture
const ev = [{ file: "src/a.ts", symbol: "alpha", role: "implementation" as const }];
const sources: Record<string, string> = { "src/a.ts": "const alpha = 1;" };
const fixture = (): ManifestInput => ({
  manifestVersion: "proofmeter.manifest/v1",
  interfaces: [
    {
      id: "x.iface",
      version: "1.2",
      kind: "json-http",
      wireId: "x.iface/v1",
      definition: ev,
      fields: {
        a: { type: "string", optional: false, semantic: "x.a", meaning: 1, unit: "label" },
        b: { type: "int", optional: true, semantic: "x.b", meaning: 1, unit: "ms", constraints: { min: 0 } },
        k: {
          type: "string",
          optional: true,
          semantic: "x.k",
          meaning: 1,
          unit: "enum",
          constraints: { enum: ["p", "q"] },
        },
      },
    },
  ],
  boundaries: [
    {
      id: "s1",
      interface: "x.iface",
      kind: "transform",
      after: null,
      implementedIn: "prod",
      unknownFields: "strip",
      preserves: ["a", "b", "k"],
      evidence: ev,
    },
    {
      id: "s2",
      interface: "x.iface",
      kind: "storage",
      after: "s1",
      implementedIn: "prod",
      unknownFields: "strip",
      preserves: ["a", "k"],
      evidence: ev,
    },
  ],
  components: [
    {
      id: "prod",
      version: "1.0.0",
      kind: "offchain",
      package: "p",
      evidence: ev,
      emits: [{ interface: "x.iface", version: "1.2", fieldsSupplied: ["a", "b"], evidence: ev }],
      effects: [
        {
          id: "row",
          kind: "local_record",
          recovery: "forward_correctable",
          finality: "local",
          retention: "retain",
          prerequisites: ["x.iface"],
          evidence: ev,
        },
        {
          id: "cfg",
          kind: "external_emission",
          recovery: "compensatable",
          finality: "external_irreversible",
          compensationScope: "configuration_only",
          compensatedBy: "prod/cfg",
          limits: ["history remains"],
          retention: "retain",
          prerequisites: [],
          evidence: ev,
        },
      ],
    },
    {
      id: "cons",
      version: "1.0.0",
      kind: "offchain",
      package: "c",
      evidence: ev,
      consumes: [
        {
          interface: "x.iface",
          range: "^1.0",
          via: "s2",
          unknownFields: "ignore",
          fieldsUsed: {
            a: { semantic: "x.a", meaning: 1, unit: "label", missingHistorical: "allowed", evidence: ev },
            k: { semantic: "x.k", meaning: 1, unit: "enum", enumPolicy: "reject_unknown", evidence: ev },
          },
          evidence: ev,
        },
      ],
    },
  ],
  migrations: [],
});
// biome-ignore lint/suspicious/noExplicitAny: fixtures are mutated into invalid shapes on purpose
type Fx = any;
const mutate = (f: (m: Fx) => void) => {
  const m: Fx = fixture();
  f(m);
  return validateManifest(m, { readSource: (p) => sources[p] });
};
const codes = (r: ReturnType<typeof validateManifest>) => r.errors.map((e) => e.code);

describe("compat manifest: version ranges", () => {
  it("^MAJOR.MINOR accepts the same MAJOR at an equal or higher MINOR only", () => {
    expect(rangeAccepts("^1.0", "1.0")).toBe(true);
    expect(rangeAccepts("^1.0", "1.7")).toBe(true);
    expect(rangeAccepts("^1.2", "1.1")).toBe(false);
    expect(rangeAccepts("^1.0", "2.0")).toBe(false);
    expect(rangeAccepts("^0.3", "0.3")).toBe(true);
  });
});

describe("compat manifest: valid fixture", () => {
  it("a minimal manifest with boundaries, consumer contracts and a compensatable effect is valid", () => {
    const r = validateManifest(fixture(), { readSource: (p) => sources[p] });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });
  it("without readSource, evidence is reported as unchecked, never assumed", () => {
    const r = validateManifest(fixture());
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toContain("evidence_unchecked");
  });
});

describe("compat manifest: rejections", () => {
  const cases: Array<[string, (m: Fx) => void, string]> = [
    ["wrong manifest format", (m) => Object.assign(m, { manifestVersion: "v2" }), "schema"],
    ["unknown top-level key", (m) => Object.assign(m, { extra: 1 }), "schema"],
    ["interface version not MAJOR.MINOR", (m) => Object.assign(m.interfaces[0], { version: "1" }), "schema"],
    [
      "interface version with leading zero",
      (m) => Object.assign(m.interfaces[0], { version: "01.0" }),
      "schema",
    ],
    [
      "consumer range not ^MAJOR.MINOR",
      (m) => Object.assign(m.components[1].consumes[0], { range: "1.0" }),
      "schema",
    ],
    ["component version not semver", (m) => Object.assign(m.components[0], { version: "1.0" }), "schema"],
    ["missing component id", (m) => Reflect.deleteProperty(m.components[0], "id"), "schema"],
    ["missing evidence", (m) => Object.assign(m.components[0], { evidence: [] }), "schema"],
    [
      "test-only evidence",
      (m) => Object.assign(m.components[0], { evidence: [{ ...ev[0], role: "test" }] }),
      "schema",
    ],
    [
      "invalid effect recovery",
      (m) => Object.assign(m.components[0].effects[0], { recovery: "undoable" }),
      "schema",
    ],
    ["duplicate component id", (m) => m.components.push({ ...m.components[1] }), "duplicate_id"],
    ["duplicate interface id", (m) => m.interfaces.push({ ...m.interfaces[0] }), "duplicate_id"],
    [
      "duplicate effect id",
      (m) => m.components[0].effects.push({ ...m.components[0].effects[0] }),
      "duplicate_id",
    ],
    ["duplicate boundary id", (m) => m.boundaries.push({ ...m.boundaries[1] }), "duplicate_id"],
    [
      "wireId MAJOR differs",
      (m) => Object.assign(m.interfaces[0], { wireId: "x.iface/v2" }),
      "wire_major_mismatch",
    ],
    [
      "emits a different version",
      (m) => Object.assign(m.components[0].emits[0], { version: "1.1" }),
      "version_mismatch",
    ],
    [
      "range excludes current version",
      (m) => Object.assign(m.components[1].consumes[0], { range: "^1.3" }),
      "range_excludes_version",
    ],
    [
      "range of another MAJOR",
      (m) => Object.assign(m.components[1].consumes[0], { range: "^2.0" }),
      "range_excludes_version",
    ],
    [
      "consumes unknown interface",
      (m) => Object.assign(m.components[1].consumes[0], { interface: "nope" }),
      "unknown_interface",
    ],
    ["interface without emitter", (m) => Object.assign(m.components[0], { emits: [] }), "no_emitter"],
    [
      "required field not supplied",
      (m) => Object.assign(m.components[0].emits[0], { fieldsSupplied: ["b"] }),
      "required_field_not_supplied",
    ],
    [
      "supplies an undeclared field",
      (m) => m.components[0].emits[0].fieldsSupplied.push("zz"),
      "unknown_field",
    ],
    [
      "consumer uses an undeclared field",
      (m) =>
        Object.assign(m.components[1].consumes[0].fieldsUsed, {
          zz: { semantic: "s", meaning: 1, unit: "u", evidence: ev },
        }),
      "unknown_field",
    ],
    [
      "consumer uses a field dropped before its boundary",
      (m) =>
        Object.assign(m.components[1].consumes[0].fieldsUsed, {
          b: { semantic: "x.b", meaning: 1, unit: "ms", evidence: ev },
        }),
      "field_not_available",
    ],
    [
      "consumes via unknown boundary",
      (m) => Object.assign(m.components[1].consumes[0], { via: "s9" }),
      "unknown_boundary",
    ],
    [
      "self dependency",
      (m) =>
        Object.assign(m.components[0], {
          consumes: [{ interface: "x.iface", range: "^1.0", unknownFields: "ignore", evidence: ev }],
        }),
      "self_dependency",
    ],
    ["boundary after unknown", (m) => Object.assign(m.boundaries[1], { after: "s9" }), "unknown_boundary"],
    [
      "boundary preserves a field lost upstream",
      (m) => {
        Object.assign(m.boundaries[0], { preserves: ["a", "k"] });
        Object.assign(m.boundaries[1], { preserves: ["a", "b"] });
      },
      "preserves_lost_field",
    ],
    ["boundary cycle", (m) => Object.assign(m.boundaries[0], { after: "s2" }), "boundary_cycle"],
    [
      "boundary on unknown component",
      (m) => Object.assign(m.boundaries[0], { implementedIn: "ghost" }),
      "unknown_component",
    ],
    [
      "derives without consuming",
      (m) =>
        Object.assign(m.components[0], {
          derives: [{ from: "x.iface", to: "x.iface", propagation: "projection", evidence: ev }],
        }),
      "derives_without_consumes",
    ],
    [
      "prerequisite not an interface",
      (m) => m.components[0].effects[0].prerequisites.push("nope"),
      "unknown_interface",
    ],
    [
      "local record with external finality",
      (m) => Object.assign(m.components[0].effects[0], { finality: "external_irreversible" }),
      "invalid_finality",
    ],
    [
      "external emission with local finality",
      (m) => Object.assign(m.components[0].effects[1], { finality: "local" }),
      "invalid_finality",
    ],
    [
      "reversible external emission",
      (m) =>
        Object.assign(m.components[0].effects[1], {
          recovery: "reversible",
          compensationScope: undefined,
          compensatedBy: undefined,
        }),
      "invalid_recovery",
    ],
    [
      "disclosure declared forward_correctable",
      (m) =>
        Object.assign(m.components[0].effects[0], { kind: "disclosure", finality: "external_irreversible" }),
      "invalid_recovery",
    ],
    [
      "authorization token retained",
      (m) =>
        Object.assign(m.components[0].effects[0], {
          kind: "authorization_token",
          recovery: "irreversible",
          finality: "external_irreversible",
          retention: "retain",
        }),
      "invalid_retention",
    ],
    [
      "compensatable without compensationScope",
      (m) => Reflect.deleteProperty(m.components[0].effects[1], "compensationScope"),
      "missing_compensation_scope",
    ],
    [
      "compensatable without compensatedBy",
      (m) => Reflect.deleteProperty(m.components[0].effects[1], "compensatedBy"),
      "missing_compensated_by",
    ],
    [
      "compensatedBy unknown effect",
      (m) => Object.assign(m.components[0].effects[1], { compensatedBy: "prod/none" }),
      "unknown_effect",
    ],
    [
      "partial compensation without limits",
      (m) => Reflect.deleteProperty(m.components[0].effects[1], "limits"),
      "missing_limits",
    ],
    [
      "compensationScope on a non-compensatable effect",
      (m) => Object.assign(m.components[0].effects[0], { compensationScope: "configuration_only" }),
      "unexpected_compensation_scope",
    ],
    [
      "null_for_historical without consumer permission",
      (m) =>
        m.migrations.push({
          id: "k-keep",
          interface: "x.iface",
          field: "k",
          boundaries: ["s2"],
          historical: "null_for_historical",
          declaration: ev,
        }),
      "null_for_historical_not_permitted",
    ],
    [
      "migration boundary does not preserve the field",
      (m) =>
        m.migrations.push({
          id: "b-keep",
          interface: "x.iface",
          field: "b",
          boundaries: ["s2"],
          historical: "backfilled",
          declaration: ev,
        }),
      "migration_not_declared",
    ],
    [
      "evidence file missing",
      (m) => Object.assign(m.components[0], { evidence: [{ ...ev[0], file: "src/missing.ts" }] }),
      "evidence_file_missing",
    ],
    [
      "evidence symbol missing",
      (m) => Object.assign(m.components[0], { evidence: [{ ...ev[0], symbol: "omega" }] }),
      "evidence_symbol_missing",
    ],
  ];
  for (const [name, f, code] of cases)
    it(`rejects: ${name}`, () => {
      const r = mutate(f);
      expect(r.ok).toBe(false);
      expect(codes(r)).toContain(code);
    });

  it("boundary cases: null_for_historical is accepted when every using consumer permits it; open migration warns", () => {
    const r = mutate((m) =>
      m.migrations.push({
        id: "a-keep",
        interface: "x.iface",
        field: "a",
        boundaries: ["s1", "s2"],
        historical: "null_for_historical",
        declaration: ev,
      }),
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toEqual(["migration_open"]);
  });
  it("boundary cases: undeclared consumer contracts and enum policy are warnings (UNKNOWN), not inferred", () => {
    const r = mutate((m) => {
      delete m.components[1].consumes[0].fieldsUsed.k.enumPolicy;
      delete m.components[1].consumes[0].unknownFields;
    });
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code).sort()).toEqual([
      "enum_policy_missing",
      "unknown_fields_undeclared",
    ]);
  });
});

describe("compat manifest: the real ProofMeter manifest", () => {
  const r = validateManifest(realManifest(), { readSource });
  it("is valid, and every evidence reference exists in the source tree", () => {
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it("declares the approved components, interfaces and T1-T4", () => {
    const m = r.manifest;
    expect(m?.components.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "provider-api",
        "mcp-agent",
        "session-signer",
        "policy-vault",
        "service-registry",
        "ops-indexer",
        "dashboard",
        "telemetry-store",
        "owner",
      ]),
    );
    expect(m?.boundaries.map((b) => b.id)).toEqual(["t1", "t2", "t3", "t4"]);
    const emitters = m?.components.filter((c) =>
      c.emits.some((e) => e.interface === "proofmeter.telemetry.attempt"),
    );
    expect(emitters?.map((c) => c.id).sort()).toEqual(["mcp-agent", "provider-api"]);
  });
  it("only mcp-agent consumes the Provider audit JSON", () => {
    const users = r.manifest?.components.filter((c) =>
      c.consumes.some((u) => u.interface === "proofmeter.audit"),
    );
    expect(users?.map((c) => c.id)).toEqual(["mcp-agent"]);
  });
  it("reports unresolved declarations as warnings instead of inferring them", () => {
    const w = r.warnings.map((x) => `${x.code}@${x.at}`);
    expect(w).toContain("fields_not_enumerated@interfaces[proofmeter.vault-events]");
    expect(w).toContain(
      "consumer_contract_missing@components[ops-indexer].consumes[proofmeter.vault-events]",
    );
    expect(w).toContain("no_declared_consumer@interfaces[proofmeter.eip712-attestation]");
  });
  it("declares the ops-api fields and exactly which of them the Dashboard reads", () => {
    const ops = r.manifest?.interfaces.find((i) => i.id === "proofmeter.ops-api");
    const dash = r.manifest?.components.find((c) => c.id === "dashboard")?.consumes[0];
    const all = Object.keys(ops?.fields ?? {});
    const read = Object.keys(dash?.fieldsUsed ?? {});
    expect(all.length).toBeGreaterThan(0);
    expect(read.every((f) => all.includes(f))).toBe(true);
    // fields the Dashboard does not read, from the source of dashboard.tsx / blocks.tsx (since #48)
    const ignored = all.filter((f) => !read.includes(f)).sort();
    expect(ignored).toEqual(
      [
        "overview.derived.receiptsLast60m",
        "overview.network.name",
        "overview.network.owner",
        "overview.onchain.accumulatorRaw",
        "overview.onchain.halfLifeSeconds",
        "overview.onchain.velocityCapRaw",
        "visuals.velocity.projection.label",
        "visuals.velocity.projection.points[].accumulatorRaw",
        "visuals.velocity.projection.points[].tSec",
        "overview.network.explorerUrl",
        "overview.network.registry",
        "overview.network.token",
        "receipts.receipts[].blockNumber",
        "receipts.receipts[].session",
        "receipts.source",
        "sessions.source",
        "summaries.generatedAt",
        "summaries.rules.attemptWindowSec",
        "timeline.entries[].session",
        "timeline.generatedAt",
        "timeline.vault",
        "visuals.budget.reconciliation.differenceRaw",
        "visuals.budget.reconciliation.source",
        "visuals.budget.segments[].sessions",
        "visuals.budget.segments[].source",
        "visuals.readAtBlock",
        "visuals.velocity.activeBlock.session",
        "visuals.velocity.activeBlock.source",
        "visuals.velocity.projection.source",
        "visuals.velocity.source",
      ].sort(),
    );
  });
  it("the Dashboard's revokeSession depends on ops-api values it sends on chain", () => {
    const eff = r.manifest?.components.find((c) => c.id === "dashboard")?.effects[0];
    expect(eff?.prerequisites).toContain("proofmeter.ops-api");
    expect(eff?.finality).toBe("external_irreversible");
  });
});

describe("compat manifest: unresolved declarations can only become UNKNOWN", () => {
  it("every warning code emitted (real manifest and fixtures) has a declared UNKNOWN consequence", () => {
    const real = validateManifest(realManifest(), { readSource });
    const bare = validateManifest(realManifest()); // evidence unchecked
    const seen = new Set([...real.warnings, ...bare.warnings].map((w) => w.code));
    for (const c of seen) expect(Object.keys(WARNING_CONSEQUENCE)).toContain(c);
    expect(seen.has("evidence_unchecked")).toBe(true);
  });
  it("a consumer edge without fieldsUsed or unknownFields is reported, never treated as resolved", () => {
    const m = realManifest() as Fx;
    const dash = m.components.find((c: { id: string }) => c.id === "dashboard");
    delete dash.consumes[0].fieldsUsed;
    delete dash.consumes[0].unknownFields;
    const v = validateManifest(m, { readSource });
    const at = "components[dashboard].consumes[proofmeter.ops-api]";
    expect(v.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ at, code: "consumer_contract_missing" }),
        expect.objectContaining({ at, code: "unknown_fields_undeclared" }),
      ]),
    );
  });
});
