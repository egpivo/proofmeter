import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  installSubrequestBudget,
  PLATFORM_SUBREQUEST_LIMIT,
  SUBREQUEST_BUDGET,
  SubrequestBudgetExceeded,
  subrequestsRemaining,
  subrequestsUsed,
  withSubrequestBudget,
} from "../src/subrequest-budget.js";

const real = globalThis.fetch;
const sent: string[] = [];
beforeAll(() => {
  globalThis.fetch = vi.fn(async (u: RequestInfo | URL) => {
    sent.push(String(u));
    return new Response("ok");
  }) as typeof fetch;
  installSubrequestBudget();
  installSubrequestBudget(); // idempotent: never double-wrapped
});
afterAll(() => {
  globalThis.fetch = real;
});

describe("per-invocation subrequest budget (Workers Free: 50)", () => {
  it("stays below the platform limit", () => {
    expect(SUBREQUEST_BUDGET).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);
  });

  it("counts fetches in a scope and rejects past the limit without sending", async () => {
    sent.length = 0;
    await withSubrequestBudget(async () => {
      for (let i = 0; i < 3; i++) await fetch(`https://x.test/${i}`);
      expect(subrequestsUsed()).toBe(3);
      expect(subrequestsRemaining()).toBe(0);
      await expect(fetch("https://x.test/over")).rejects.toBeInstanceOf(SubrequestBudgetExceeded);
    }, 3);
    expect(sent).toEqual(["https://x.test/0", "https://x.test/1", "https://x.test/2"]);
  });

  it("concurrent invocations have separate budgets; outside a scope nothing is counted", async () => {
    sent.length = 0;
    const run = (tag: string) =>
      withSubrequestBudget(async () => {
        await fetch(`https://x.test/${tag}/a`);
        await new Promise((r) => setTimeout(r, 5));
        await fetch(`https://x.test/${tag}/b`);
        return subrequestsUsed();
      }, 2);
    expect(await Promise.all([run("p"), run("q")])).toEqual([2, 2]);
    await fetch("https://x.test/alarm");
    expect(subrequestsRemaining()).toBe(Number.POSITIVE_INFINITY);
    expect(sent).toHaveLength(5);
  });
});
