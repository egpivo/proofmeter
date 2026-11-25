import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { gitResolveCommit, runImpactCli } from "../src/node/impact-cli.js";

/** Regression tests for the M2 CLI review findings (R6 usage errors, R7 path resolution, R8 provenance). */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const MANIFEST = "packages/shared/compat/proofmeter.manifest.json";
const cli = (...argv: string[]) => {
  const r = runImpactCli(argv, { repoRoot });
  return { code: r.code, out: JSON.parse(r.stdout) };
};
const tmp = mkdtempSync(join(tmpdir(), "pm-impact-cli-"));
const file = (name: string, text: string) => {
  const p = join(tmp, name);
  writeFileSync(p, text);
  return p;
};

describe("R6: CLI usage and input errors fail cleanly with exit code 3 and a JSON report", () => {
  for (const argv of [["--executions"], ["--base"], ["--commit"], ["--base", "--commit", "abc"], ["--bogus"]])
    it(`argv ${JSON.stringify(argv)}`, () => {
      const r = cli(...argv);
      expect(r.code).toBe(3);
      expect(r.out.ok).toBe(false);
      expect(r.out.inputErrors[0].code).toBe("cli_usage");
    });

  it("a missing file, malformed JSON or a non-array executions file is invalid input", () => {
    expect(cli("no/such/candidate.json").out.inputErrors[0].code).toBe("cli_input");
    expect(cli("--executions", file("bad.json", "{not json")).code).toBe(3);
    const obj = cli("--executions", file("obj.json", '{"records": []}'));
    expect(obj.code).toBe(3);
    expect(obj.out.inputErrors[0].message).toMatch(/JSON array/);
  });

  it("an unresolvable --commit is invalid input", () => {
    const r = cli("--commit", "0000000");
    expect(r.code).toBe(3);
    expect(r.out.inputErrors.map((e: { code: string }) => e.code)).toContain("commit_unresolved");
  });
});

describe("R7: path resolution", () => {
  it("relative paths resolve against the repository root, absolute paths as given", () => {
    const rel = cli(MANIFEST, "--base", MANIFEST);
    expect(rel.code).toBe(0);
    expect(rel.out.provenance.inputs).toMatchObject({ base: MANIFEST, candidate: MANIFEST });
    const abs = cli(resolve(repoRoot, MANIFEST));
    expect(abs.code).toBe(0);
    expect(abs.out.provenance.inputs.candidate).toBe(MANIFEST);
  });
});

describe("R5/R8: commit resolution and provenance through the CLI", () => {
  it("a short --commit is resolved to the full SHA with git and recorded", () => {
    const full = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    expect(gitResolveCommit(repoRoot)(full.slice(0, 7))).toBe(full);
    expect(gitResolveCommit(repoRoot)("HEAD")).toBeUndefined(); // only hex SHAs are resolved
    const r = cli("--commit", full.slice(0, 7));
    expect(r.code).toBe(0);
    expect(r.out.provenance).toMatchObject({ commit: full, evidenceChecked: true });
    expect(r.out.provenance.baseDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.out.provenance.candidateDigest).toBe(r.out.provenance.baseDigest);
  });
});
