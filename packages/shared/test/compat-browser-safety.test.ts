import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeImpact, canonicalManifest } from "../src/compat/index.js";
import { manifestDigest, sha256Hex } from "../src/node/digest.js";
import { runImpactCli } from "../src/node/impact-cli.js";

/** R10: the public compat entry point stays browser-compatible; SHA-256 lives behind the Node subpath. */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const require = createRequire(import.meta.url);
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

/** Every module reachable from `entry` through relative imports, and every bare specifier they import. */
function importGraph(entry: string): { files: string[]; bare: string[] } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(
      /(?:import|export)[^"']*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g,
    )) {
      const spec = (m[1] ?? m[2]) as string;
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
      else bare.add(spec);
    }
  };
  visit(entry);
  return { files: [...files], bare: [...bare] };
}

describe("R10: @proofmeter/shared/compat has no Node built-in dependency", () => {
  it("no module reachable from src/compat/index.ts imports a Node built-in", () => {
    const g = importGraph(resolve(here, "../src/compat/index.ts"));
    expect(g.files.length).toBeGreaterThan(3);
    expect(g.bare.filter((s) => BUILTINS.has(s) || s.startsWith("node:"))).toEqual([]);
    // third-party dependencies of the entry point: only zod, which is browser-safe
    expect(g.bare.sort()).toEqual(["zod"]);
  });

  it("the package export map points ./compat at the compat entry", () => {
    const pkg = require("../package.json");
    expect(pkg.exports["./compat"].source).toBe("./src/compat/index.ts");
  });

  it("the Node subpath does import node:crypto (the digest lives there)", () => {
    expect(importGraph(resolve(here, "../src/node/digest.ts")).bare).toContain("node:crypto");
  });
});

describe("R10: digests are SHA-256 and provenance is deterministic", () => {
  const manifest = JSON.parse(readFileSync(resolve(here, "../compat/proofmeter.manifest.json"), "utf8"));
  const independent = createHash("sha256").update(canonicalManifest(manifest), "utf8").digest("hex");

  it("manifestDigest is SHA-256 of the canonical manifest", () => {
    expect(manifestDigest(manifest)).toBe(independent);
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("the CLI reports SHA-256 digests, identically across runs", () => {
    const a = JSON.parse(runImpactCli([], { repoRoot }).stdout);
    const b = JSON.parse(runImpactCli([], { repoRoot }).stdout);
    expect(a.provenance.baseDigest).toBe(independent);
    expect(a.provenance.candidateDigest).toBe(independent);
    expect(a).toEqual(b);
  });

  it("without an injected digest the report carries no digests and no record can bind", () => {
    const r = analyzeImpact(manifest, manifest, { executions: [] });
    expect(r.provenance).toMatchObject({ baseDigest: null, candidateDigest: null });
  });
});
