import { buildBudgetBar, makeLabeler } from "@proofmeter/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as fx from "../preview/fixtures.js";
import type { DashboardData } from "../src/api.js";
import { halfLifeText } from "../src/blocks.js";
import {
  ActivitySection,
  attentionItems,
  recordedAgent,
  SessionCard,
  SessionLimitsTable,
  unlabelledName,
} from "../src/dashboard.js";

const at = <T,>(a: T[], i: number): T => {
  const v = a[i];
  if (v === undefined) throw new Error(`fixture item ${i} missing`);
  return v;
};
const base: DashboardData = {
  overview: fx.overview,
  sessions: fx.sessions,
  receipts: fx.receipts,
  summaries: { ...fx.summaries, items: [] },
  visuals: fx.visuals,
  timeline: fx.timeline,
};
// Production case: a revoked session with no recorded agent; the API label is then the address itself.
const unlabelled = { ...at(fx.sessions, 2), label: fx.OLD_CODEX, status: "revoked" as const };

describe("revoked session labelling", () => {
  it("an unlabelled revoked session is 'Revoked session', with the address as secondary data", () => {
    const html = renderToStaticMarkup(<SessionCard s={unlabelled} decimals={6} />);
    expect(html).toContain("Revoked session");
    expect(html).not.toContain("Session label: 0x");
    expect(html).toContain(`title="${fx.OLD_CODEX}"`);
  });
  it("never invents an agent name; a recorded label is still shown", () => {
    expect(recordedAgent(unlabelled)).toBeNull();
    expect(recordedAgent({ label: "Codex", address: fx.CODEX })).toBe("Codex");
    expect(unlabelledName({ status: "active" })).toBe("Unlabelled session");
    expect(unlabelledName({ status: "expired" })).toBe("Expired session");
    const html = renderToStaticMarkup(<SessionLimitsTable d={{ ...base, sessions: [unlabelled] }} />);
    expect(html).toContain("Revoked session");
    expect(html).not.toMatch(/Codex|Claude/);
  });
});

describe("Activity session provenance", () => {
  it("each receipt row shows the session key from the Receipt event, not from the agent name", () => {
    const r = { ...at(fx.receipts, 0), runtime: at(fx.receipts, 0).session }; // no recorded agent
    const html = renderToStaticMarkup(<ActivitySection d={{ ...base, receipts: [r] }} />);
    expect(html).toContain("<th>Session</th>");
    expect(html).toMatch(new RegExp(`data-label="Session"><code title="${r.session}"`));
    expect(html).toContain("Not recorded");
  });
});

describe("Overview warning: lag vs accounting", () => {
  const bar = (spent: bigint, indexed: bigint) =>
    buildBudgetBar({
      ownerCapRaw: 100_000n,
      ownerSpentRaw: spent,
      receipts: [
        {
          session: fx.CODEX,
          amountRaw: 30_000n,
          timestamp: 1,
          txHash: "0x01",
          requestId: "0x02",
          sessionGeneration: 1n,
        },
      ],
      label: makeLabeler({}),
      indexedToBlock: indexed,
      headBlock: 1_024n,
    });
  const items = (b: ReturnType<typeof bar>) =>
    attentionItems({
      ...base,
      visuals: { ...base.visuals, velocity: { ...base.visuals.velocity, activeBlock: null }, budget: b },
    });
  it("zero difference with normal lag raises no attention item", () => {
    expect(items(bar(30_000n, 1_000n)).filter((i) => i.key === "reconcile")).toEqual([]);
  });
  it("a genuine difference is still raised, with and without lag", () => {
    expect(items(bar(40_000n, 1_000n)).find((i) => i.key === "reconcile")?.text).toMatch(
      /differs .* by 10000/,
    );
    expect(items(bar(40_000n, 1_024n)).find((i) => i.key === "reconcile")?.text).toMatch(
      /differs .* by 10000/,
    );
  });
});

describe("half-life copy", () => {
  it("is human-readable with the exact seconds", () => {
    expect(halfLifeText(3600)).toBe("1 hour (3,600 seconds)");
    expect(halfLifeText(120)).toBe("2 minutes (120 seconds)");
    expect(halfLifeText(90)).toBe("1.5 minutes (90 seconds)");
    expect(halfLifeText(45)).toBe("45 seconds");
  });
});
