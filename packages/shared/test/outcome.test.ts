import { describe, expect, it } from "vitest";
import { buildOutcome, PaymentOutcomeSchema } from "../src/outcome.js";

describe("payment outcome envelope", () => {
  it("permanent denials: blocked, not retryable, never an estimate", () => {
    for (const reasonCode of ["SessionRevoked", "OwnerCapExceeded", "SessionCapExceeded", "wrong_vault"]) {
      const o = buildOutcome({
        reasonCode,
        stage: "preflight",
        transactionState: "not_signed",
        estimatedRetryAfterSec: 60,
      });
      expect(o).toMatchObject({ status: "blocked", retryable: false, transactionState: "not_signed" });
      expect(o.estimatedRetryAfterSec).toBeUndefined();
      expect(o.doNotSubmitAnotherPayment).toBeUndefined();
    }
  });

  it("velocity: blocked, retryable, with the derived estimate", () => {
    const o = buildOutcome({
      reasonCode: "VelocityCapExceeded",
      stage: "simulation",
      transactionState: "not_signed",
      estimatedRetryAfterSec: 41,
    });
    expect(o).toMatchObject({ status: "blocked", retryable: true, estimatedRetryAfterSec: 41 });
    expect(
      buildOutcome({
        reasonCode: "VelocityCapExceeded",
        stage: "simulation",
        transactionState: "not_signed",
        estimatedRetryAfterSec: null,
      }).estimatedRetryAfterSec,
    ).toBeUndefined();
  });

  it("any state after signing is pending/held, never retryable, and says do not pay again", () => {
    for (const transactionState of [
      "signed",
      "broadcast_unknown",
      "pending",
      "confirmed",
      "rpc_verified",
    ] as const) {
      const o = buildOutcome({
        reasonCode: "VelocityCapExceeded",
        stage: "broadcast",
        transactionState,
        estimatedRetryAfterSec: 5,
      });
      expect(o).toMatchObject({ status: "pending", retryable: false, doNotSubmitAnotherPayment: true });
      expect(o.estimatedRetryAfterSec).toBe(5); // velocity estimate passes through only for that code
    }
    const held = buildOutcome({
      reasonCode: "receipt_mismatch",
      stage: "reconciliation",
      transactionState: "reconciliation_required",
    });
    expect(held).toMatchObject({
      status: "reconciliation_required",
      retryable: false,
      doNotSubmitAnotherPayment: true,
    });
  });

  it("transient infrastructure before signing is retryable; unknown codes are failed, not retryable", () => {
    expect(
      buildOutcome({ reasonCode: "rpc_unavailable", stage: "preflight", transactionState: "not_signed" }),
    ).toMatchObject({
      status: "blocked",
      retryable: true,
    });
    expect(
      buildOutcome({ reasonCode: "weird", stage: "preflight", transactionState: "not_signed" }),
    ).toMatchObject({
      status: "failed",
      retryable: false,
    });
  });

  it("schema-valid", () => {
    expect(() =>
      PaymentOutcomeSchema.parse(
        buildOutcome({ reasonCode: "delivered", stage: "provider", transactionState: "delivered" }),
      ),
    ).not.toThrow();
  });
});
