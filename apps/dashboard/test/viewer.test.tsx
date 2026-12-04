import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { canOfferRevoke } from "../src/App.js";
import { ViewerBanner } from "../src/tenant/TenantApp.js";

describe("read-only viewer Dashboard", () => {
  it("never offers Revoke to a viewer; the Owner still gets it for active sessions", () => {
    expect(canOfferRevoke({ status: "active" }, true)).toBe(false);
    expect(canOfferRevoke({ status: "active" }, undefined)).toBe(true);
    expect(canOfferRevoke({ status: "revoked" }, undefined)).toBe(false);
  });
  it("the banner names the observed vault and labels blocked attempts as off-chain observations", () => {
    const html = renderToStaticMarkup(<ViewerBanner vault="0x1B4ecd08476f2CD15Fea2686255556C35e47D249" />);
    expect(html).toContain("Read-only view");
    expect(html).toContain("0x1B4ecd08476f2CD15Fea2686255556C35e47D249");
    expect(html).toContain("off-chain observations");
    expect(html).not.toMatch(/<button/);
  });
});
