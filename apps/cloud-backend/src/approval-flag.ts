/** REQUIRE_PAYMENT_APPROVAL: unset or "0" = off (autonomous, the default), "1" = per-payment Owner approval;
 * anything else refuses to start (fail closed). */
export function parseRequireApproval(v: string | undefined): boolean {
  if (v === undefined || v === "0") return false;
  if (v === "1") return true;
  throw new Error("REQUIRE_PAYMENT_APPROVAL must be unset, 0 or 1");
}
