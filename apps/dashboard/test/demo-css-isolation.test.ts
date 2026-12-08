/**
 * The public demo (?view=demo) and the Owner Dashboard share one CSS bundle (main.tsx imports both views).
 * Guards against the regression where the Owner's `.session` grid laid out the demo's session cards in three
 * columns, and demo rules (.card, .sessions, .meter, .items, .limits) restyled the Owner Dashboard:
 *  - every demo.css rule is scoped under the demo root `.demo`;
 *  - no class used by DemoView is also styled by the Owner stylesheet.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const demoCss = readFileSync(join(src, "demo", "demo.css"), "utf8");
const ownerCss = readFileSync(join(src, "styles.css"), "utf8");
const demoTsx = readFileSync(join(src, "demo", "DemoView.tsx"), "utf8");

/** Selectors of every rule (comments and at-rule preludes removed). */
function selectors(css: string): string[] {
  const out: string[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of clean.matchAll(/([^{}]+)\{/g)) {
    const prelude = (m[1] as string).trim();
    if (prelude.startsWith("@")) continue;
    out.push(...prelude.split(",").map((s) => s.trim()));
  }
  return out;
}

const classesIn = (sel: string) => [...sel.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1] as string);

describe("demo CSS isolation", () => {
  it("every demo.css rule is scoped under .demo", () => {
    const unscoped = selectors(demoCss).filter((s) => !(s === ".demo" || s.startsWith(".demo ")));
    expect(unscoped).toEqual([]);
  });

  it("no DemoView class is also styled by the Owner stylesheet", () => {
    const demoClasses = new Set<string>();
    for (const m of demoTsx.matchAll(/className=\{?[`"]([^`"]*)/g))
      for (const t of (m[1] as string).split(/\s+/)) if (/^[A-Za-z_][\w-]*$/.test(t)) demoClasses.add(t);
    // TIER_CLASS values are applied as classes too
    for (const m of demoTsx.matchAll(/"(t-[\w-]+)"/g)) demoClasses.add(m[1] as string);
    const ownerClasses = new Set(selectors(ownerCss).flatMap(classesIn));
    expect([...demoClasses].filter((c) => ownerClasses.has(c))).toEqual([]);
    expect(demoClasses.size).toBeGreaterThan(20); // the extraction found the markup
  });
});
