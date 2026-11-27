import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyEvidence,
  DISAGREEMENT_SCHEMA_VERSION,
  type DisagreementInput,
  safeRecord,
  sourceIdentity,
} from "../src/index.js";
import { DisagreementLedger } from "../src/node/index.js";

const RID = `0x${"11".repeat(32)}`;
const TX = `0x${"22".repeat(32)}`;
const base: DisagreementInput = {
  type: "rpc_vs_explorer",
  correlationId: RID,
  requestId: RID,
  txHash: TX,
  chainId: 44005,
  vault: "0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0",
  recordedBy: "provider-api",
  sources: [
    { role: "expected", kind: "rpc", identity: "https://rpc-test.qday.info" },
    { role: "observed", kind: "explorer", identity: "https://explorer-test.qday.info" },
  ],
  fields: [{ field: "receipt.amount", expected: "10000", observed: "10001" }],
  reasonCode: "explorer_mismatch",
  evidenceRefs: [`tx:${TX}`],
};

let dir: string | undefined;
const open = () => {
  dir ??= mkdtempSync(join(tmpdir(), "pm-ledger-"));
  return new DisagreementLedger(join(dir, "ledger.sqlite"));
};
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("H6 disagreement ledger", () => {
  it("records a versioned disagreement with sources, correlation and field-level evidence", () => {
    const l = open();
    const id = l.record(base);
    const [d] = l.list({ requestId: RID });
    expect(d).toMatchObject({
      schema: DISAGREEMENT_SCHEMA_VERSION,
      id,
      type: "rpc_vs_explorer",
      correlationId: RID,
      requestId: RID,
      txHash: TX,
      chainId: 44005,
      vault: base.vault.toLowerCase(),
      status: "unresolved",
      fields: [{ field: "receipt.amount", expected: "10000", observed: "10001" }],
      resolutions: [],
    });
    expect(d?.sources.map((s) => s.kind)).toEqual(["rpc", "explorer"]);
    expect(d?.observedAt).toBeGreaterThan(0);
    l.close();
  });

  it("is append-only: UPDATE and DELETE are refused at the database level", () => {
    const l = open();
    const id = l.record(base);
    expect(() => l.db.prepare("UPDATE disagreements SET type = 'x' WHERE id = ?").run(id)).toThrow(
      /append-only/,
    );
    expect(() => l.db.prepare("DELETE FROM disagreements WHERE id = ?").run(id)).toThrow(/append-only/);
    l.resolve(id, { resolution: "operator_review", resolvedBy: "owner" });
    expect(() => l.db.prepare("DELETE FROM disagreement_resolutions").run()).toThrow(/append-only/);
    l.close();
  });

  it("resolution appends history (never overwrites) and never authorizes a payment", () => {
    const l = open();
    const id = l.record(base);
    const r1 = l.resolve(id, {
      resolution: "explorer_caught_up",
      resolvedBy: "operator",
      evidenceRefs: ["x"],
    });
    expect(r1.authorizesPayment).toBe(false);
    l.resolve(id, { status: "unresolved", resolution: "reopened", resolvedBy: "operator" });
    const [d] = l.list();
    expect(d?.status).toBe("unresolved");
    expect(d?.resolutions.map((r) => r.resolution)).toEqual(["explorer_caught_up", "reopened"]);
    expect(d?.resolutions.every((r) => r.authorizesPayment === false)).toBe(true);
    expect(l.list({ status: "resolved" })).toHaveLength(0);
    expect(() => l.resolve("missing", { resolution: "x", resolvedBy: "y" })).toThrow();
    l.close();
  });

  it("persists across reopen (restart safety) and keeps recovery evidence separately", () => {
    let l = open();
    const id = l.record(base);
    l.recordRecovery({
      requestId: RID,
      txHash: TX,
      chainId: 31337,
      vault: base.vault,
      recordedBy: "mcp-agent:claude",
      fromState: "broadcast_unknown",
      toState: "delivered",
      method: "receipt_by_original_tx_hash",
    });
    l.close();
    l = open();
    expect(l.list().map((d) => d.id)).toEqual([id]);
    expect(l.recoveries(RID)).toMatchObject([
      { fromState: "broadcast_unknown", toState: "delivered", txHash: TX },
    ]);
    l.close();
  });

  it("validates input: two sources minimum, hex ids, known type", () => {
    const l = open();
    expect(() => l.record({ ...base, sources: base.sources.slice(0, 1) })).toThrow();
    expect(() => l.record({ ...base, requestId: "nope" })).toThrow();
    expect(() => l.record({ ...base, type: "other" as never })).toThrow();
    l.close();
  });

  it("safeRecord never throws into the caller's decision path", () => {
    const broken = {
      record: () => {
        throw new Error("disk full");
      },
    };
    const errors: string[] = [];
    expect(safeRecord(broken, base, (m) => errors.push(m))).toEqual({
      recorded: false,
      error: "disagreement ledger write failed: Error",
    });
    expect(errors).toEqual(["disagreement ledger write failed: Error"]);
    expect(safeRecord(undefined, base)).toEqual({ recorded: false, error: "no_ledger" });
  });

  it("source identities keep only the origin (no credentials, path or query)", () => {
    expect(sourceIdentity("https://user:secret@rpc.example/v1/key123?apikey=x")).toBe("https://rpc.example");
    expect(sourceIdentity("not a url")).toBe("invalid-url");
  });
});

describe("H6 evidence classification: not every failure is a disagreement", () => {
  it.each([
    ["explorer_mismatch", "disagreement"],
    ["explorer_block_identity_mismatch", "disagreement"],
    ["audit_mismatch", "disagreement"],
    ["payment_verification_failed", "disagreement"],
    ["provider_rejected_claim:payment_verification_failed", "disagreement"],
    ["settlement_evidence_disagreement", "withholding"],
    ["provider_rejected_claim:settlement_evidence_disagreement", "withholding"],
    ["provider_rejected_claim:request_id_already_claimed", "policy_denial"],
    ["provider_rejected_claim:settlement_evidence_pending", "unavailable_or_pending"],
    ["explorer_malformed", "malformed_evidence"],
    ["explorer_invalid_request", "malformed_evidence"],
    ["explorer_redirect", "malformed_evidence"],
    ["rpc_evidence_incomplete", "malformed_evidence"],
    ["broadcast_unknown", "ambiguous_broadcast"],
    ["confirmation_timeout", "ambiguous_broadcast"],
    ["payment_not_confirmed", "ambiguous_broadcast"],
    ["settlement_evidence_pending", "unavailable_or_pending"],
    ["explorer_not_indexed", "unavailable_or_pending"],
    ["rpc_canonical_block_changed", "unavailable_or_pending"],
    ["rpc_unavailable", "unavailable_or_pending"],
    ["VelocityCapExceeded", "policy_denial"],
    ["SessionRevoked", "policy_denial"],
    ["something_new", "policy_denial"],
  ])("%s → %s", (code, cls) => {
    expect(classifyEvidence(code)).toBe(cls);
  });

  it("safeRecord applies the classification at the recording site: non-disagreements are never written", () => {
    const l = open();
    expect(safeRecord(l, { ...base, reasonCode: "explorer_malformed" })).toEqual({
      recorded: false,
      skipped: "malformed_evidence",
    });
    expect(
      safeRecord(l, { ...base, reasonCode: "provider_rejected_claim:settlement_evidence_disagreement" }),
    ).toEqual({
      recorded: false,
      skipped: "withholding",
    });
    expect(l.list()).toEqual([]);
    expect(safeRecord(l, { ...base, reasonCode: "explorer_mismatch" })).toMatchObject({ recorded: true });
    l.close();
  });
});

describe("H6 ledger hygiene", () => {
  it("refuses a path that aliases a payment/quote database, by name or by content", () => {
    dir ??= mkdtempSync(join(tmpdir(), "pm-ledger-"));
    const d = dir;
    const journal = join(d, "mcp.sqlite");
    const db = new DatabaseSync(journal);
    db.exec("CREATE TABLE payment_journal (request_id TEXT PRIMARY KEY)");
    db.close();
    expect(() => new DisagreementLedger(journal)).toThrow(/existing payment\/quote database/);
    expect(
      () => new DisagreementLedger(join(d, "x.sqlite"), { mustNotAlias: [join(d, "x.sqlite")] }),
    ).toThrow(/aliases/);
    symlinkSync(journal, join(d, "link.sqlite"));
    expect(() => new DisagreementLedger(join(d, "link.sqlite"), { mustNotAlias: [journal] })).toThrow(
      /aliases/,
    );
    const q = join(d, "provider.sqlite");
    const qd = new DatabaseSync(q);
    qd.exec("CREATE TABLE quotes (request_id TEXT PRIMARY KEY)");
    qd.close();
    expect(() => new DisagreementLedger(q)).toThrow(/quotes/);
  });
});
