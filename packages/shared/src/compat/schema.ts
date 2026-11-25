import { z } from "zod";

/**
 * ProofMeter component manifest, `proofmeter.manifest/v1` (Compatibility Design v1, rev 5; M1).
 *
 * Structural declarations only. Compatibility evaluation (Impact) and Replay are separate milestones.
 *
 * Versions are kept apart:
 *   manifestVersion  format of this document
 *   component        package semver; history only, never used to decide compatibility
 *   interface        MAJOR.MINOR; consumers declare ^MAJOR.MINOR ranges. The wire carries MAJOR only.
 *
 * Roles (design names in parentheses): emits (provides), consumes (requires), derives (transforms).
 */

/**
 * Format compatibility contract for v1. Revisions of v1 may only add optional keys or relax a constraint,
 * so every document valid under an earlier v1 revision stays valid, with the same meaning, under a later
 * one. M2 revisions so far: `historical` optional (omitted = undecided, migration open); `backfill` and
 * `safeHandling` added (optional). A document using these is read only by a validator of this revision or
 * later; the validator travels with the manifest in the same commit. A change that removes a key,
 * tightens a constraint or changes a meaning requires `proofmeter.manifest/v2`.
 *
 * One known exception, accepted before v1 is released: the M2 validator rejects `safeHandling` on a declared
 * field without an enum constraint (`safe_handling_not_enum`). An earlier M2 revision ignored such a
 * declaration; it never had a meaning (safe handling of new enum values needs an enum), so no document
 * changes meaning, but a document carrying it is now invalid input. On an interface whose fields are not
 * enumerated it is only a warning (`safe_handling_unverifiable`). No tightening after release.
 */
export const MANIFEST_FORMAT = "proofmeter.manifest/v1" as const;

const id = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "lowercase id: [a-z0-9._-]");
export const InterfaceVersion = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "MAJOR.MINOR");
export const VersionRange = z.string().regex(/^\^(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "^MAJOR.MINOR");
/** Package semver; "unversioned" when the component has no package version (contracts, external actors). */
const componentVersion = z.union([
  z.string().regex(/^\d+\.\d+\.\d+$/, "MAJOR.MINOR.PATCH"),
  z.literal("unversioned"),
]);

/** A pointer into the source tree. `symbol` must occur verbatim in `file` (checked by evidence validation). */
export const EvidenceSchema = z.strictObject({
  file: z.string().min(1),
  symbol: z.string().min(1),
  role: z.enum(["implementation", "test"]),
});
/** Every declaration needs at least one implementation reference; tests are supporting evidence. */
const evidence = z
  .array(EvidenceSchema)
  .min(1)
  .refine((e) => e.some((x) => x.role === "implementation"), "needs at least one implementation evidence");

const Constraints = z.strictObject({
  enum: z.array(z.string()).min(1).optional(),
  pattern: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

/** What an interface guarantees about one field (emitter side). Field names may be dotted paths. */
export const FieldContractSchema = z.strictObject({
  type: z.enum([
    "string",
    "int",
    "number",
    "boolean",
    "object",
    "array",
    "address",
    "bytes32",
    "uint-string",
  ]),
  optional: z.boolean(),
  semantic: z.string().min(1),
  meaning: z.number().int().min(1),
  unit: z.string().min(1),
  constraints: Constraints.optional(),
});

/** What a consumer relies on for one field. Semantic compatibility needs this AND the field contract. */
export const ConsumerFieldSchema = z.strictObject({
  semantic: z.string().min(1),
  meaning: z.number().int().min(1),
  unit: z.string().min(1),
  accepts: Constraints.optional(),
  /** Required for enum fields; omitted means UNKNOWN for enum widening. */
  enumPolicy: z.enum(["ignore_unknown", "reject_unknown"]).optional(),
  /** Whether rows written before the field existed may lack it. Omitted = not permitted. */
  missingHistorical: z.enum(["allowed", "forbidden"]).optional(),
  /** Provider-asserted vs independently verified by this consumer. */
  verification: z.enum(["independent", "asserted"]).optional(),
  /**
   * Semantic handling of enum values beyond the original set. `accepts.enum` is syntactic acceptance only;
   * a new value is semantically compatible only if listed here, with implementation evidence of how it is
   * handled and a conformance test exercising it.
   */
  safeHandling: z
    .strictObject({
      values: z.array(z.string()).min(1),
      evidence: evidence.refine((e) => e.some((x) => x.role === "test"), "needs a conformance test"),
    })
    .optional(),
  evidence,
});

export const InterfaceSchema = z.strictObject({
  id,
  version: InterfaceVersion,
  kind: z.enum(["json-http", "sqlite", "evm-events", "evm-calls", "mcp"]),
  /** Identifier carried on the wire, if any (MAJOR only), e.g. "proofmeter.audit/v1". */
  wireId: z.string().optional(),
  /** Schema definition that owns the interface. */
  definition: evidence,
  /** Omitted: fields not enumerated yet; semantic evaluation of its consumers is UNKNOWN. */
  fields: z.record(z.string(), FieldContractSchema).optional(),
});

const EmitsSchema = z.strictObject({
  interface: id,
  version: InterfaceVersion,
  /** Fields this emitter actually supplies. Omitted with enumerated fields = not declared. */
  fieldsSupplied: z.array(z.string()).optional(),
  evidence,
});

const ConsumesSchema = z.strictObject({
  interface: id,
  range: VersionRange,
  /** Boundary this consumer reads after (e.g. "t3"); omitted = reads the emitted form. */
  via: id.optional(),
  unknownFields: z.enum(["ignore", "reject"]).optional(),
  fieldsUsed: z.record(z.string(), ConsumerFieldSchema).optional(),
  evidence,
});

const DerivesSchema = z.strictObject({
  from: id,
  to: id,
  /** Boundary that performs the derivation (e.g. "t4"). */
  via: id.optional(),
  propagation: z.enum(["projection", "passthrough"]),
  evidence,
});

export const RecoverySchema = z.enum(["reversible", "compensatable", "forward_correctable", "irreversible"]);
export const FinalitySchema = z.enum(["local", "external_irreversible"]);

export const EffectSchema = z.strictObject({
  id,
  kind: z.enum(["local_record", "disclosure", "external_emission", "authorization_token"]),
  recovery: RecoverySchema,
  finality: FinalitySchema,
  /** Required iff recovery = compensatable. */
  compensationScope: z.enum(["configuration_only", "access_restoration", "state_restoration"]).optional(),
  /** Effect id ("component/effect") that compensates this one. Required iff recovery = compensatable. */
  compensatedBy: z.string().optional(),
  limits: z.array(z.string()).optional(),
  retention: z.enum(["retain", "ephemeral", "forbidden"]),
  /** Interfaces this effect actually depends on. */
  prerequisites: z.array(id),
  evidence,
});

export const ComponentSchema = z.strictObject({
  id,
  version: componentVersion,
  kind: z.enum(["offchain", "onchain", "external"]),
  /** Workspace package or source location implementing the component. */
  package: z.string().min(1),
  evidence,
  emits: z.array(EmitsSchema).default([]),
  consumes: z.array(ConsumesSchema).default([]),
  derives: z.array(DerivesSchema).default([]),
  effects: z.array(EffectSchema).default([]),
});

/** A transformation or storage step an interface's records pass through, in order (T1..T4). */
export const BoundarySchema = z.strictObject({
  id,
  interface: id,
  kind: z.enum(["transform", "storage", "projection"]),
  /** Previous boundary on the same interface; null = first after emission. */
  after: id.nullable(),
  /** Component whose code implements the boundary (it may be shared by several components). */
  implementedIn: z.string().min(1),
  /** How the step treats fields not in the interface schema. */
  unknownFields: z.enum(["strip", "reject", "pass"]),
  /** Declared interface fields that leave this boundary; every other field does not. */
  preserves: z.array(z.string()),
  evidence,
});

/** A declared migration and the evidence that would complete it (rev 4 §2, rev 5 §4). */
export const MigrationSchema = z.strictObject({
  id,
  interface: id,
  field: z.string().min(1),
  /** Boundaries changed so the field is preserved (e.g. ["t2", "t3"]). */
  boundaries: z.array(id).min(1),
  /** Historical-data decision; omitted = not decided, the migration stays open. */
  historical: z.enum(["backfilled", "null_for_historical"]).optional(),
  /** Completion evidence for `backfilled` (the backfill implementation); without it the migration stays open. */
  backfill: evidence.optional(),
  declaration: evidence,
  /** Hashed round-trip conformance observation; absent = migration still open. */
  roundTrip: z
    .strictObject({ observation: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
    .optional(),
});

export const ManifestSchema = z.strictObject({
  manifestVersion: z.literal(MANIFEST_FORMAT),
  interfaces: z.array(InterfaceSchema).min(1),
  boundaries: z.array(BoundarySchema).default([]),
  components: z.array(ComponentSchema).min(1),
  migrations: z.array(MigrationSchema).default([]),
});

export type Manifest = z.infer<typeof ManifestSchema>;
export type ManifestInput = z.input<typeof ManifestSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type ManifestInterface = z.infer<typeof InterfaceSchema>;
export type ManifestComponent = z.infer<typeof ComponentSchema>;
export type ManifestEffect = z.infer<typeof EffectSchema>;
export type ManifestBoundary = z.infer<typeof BoundarySchema>;
