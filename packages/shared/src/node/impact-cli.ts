import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { analyzeImpact, type ImpactReport } from "../compat/impact.js";
import { sha256Hex } from "./digest.js";

/**
 * The `compat:impact` CLI (M2), as a function so it can be tested.
 *
 *   impact [candidate.json] [--base base.json] [--commit sha] [--executions records.json]
 *
 * Paths: every relative path given on the command line, and every evidence path in a manifest, is resolved
 * against the repository root (never the current directory). Defaults: base and candidate are the committed
 * manifest. Exit codes: 0 allow / allow_with_notice, 2 operator_review, 3 block or invalid input (including
 * usage errors, unreadable files and malformed JSON, which are reported as an ok: false JSON report).
 */

export interface CliResult {
  code: 0 | 2 | 3;
  stdout: string;
}

export interface CliEnv {
  repoRoot: string;
  /** Committed manifest path, relative to repoRoot. */
  manifestPath?: string;
  /** Resolves a SHA to a full commit SHA; defaults to `git rev-parse` in repoRoot. */
  resolveCommit?: (sha: string) => string | undefined;
}

const DEFAULT_MANIFEST = "packages/shared/compat/proofmeter.manifest.json";
const FLAGS = new Set(["--base", "--commit", "--executions"]);

/** Exactly one commit, or undefined (unknown, ambiguous short SHA, or not a git repository). */
export function gitResolveCommit(repoRoot: string): (sha: string) => string | undefined {
  return (sha) => {
    if (!/^[0-9a-f]{4,40}$/i.test(sha)) return undefined;
    try {
      const out = execFileSync("git", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
    } catch {
      return undefined;
    }
  };
}

function invalid(code: string, message: string, inputs: Record<string, unknown> = {}): CliResult {
  const report = { ok: false, inputErrors: [{ at: "cli", code, message }], provenance: { inputs } };
  return { code: 3, stdout: `${JSON.stringify(report, null, 2)}\n` };
}

export function runImpactCli(argv: string[], env: CliEnv): CliResult {
  const root = resolve(env.repoRoot);
  const at = (p: string) => (isAbsolute(p) ? p : resolve(root, p));
  const opts: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return invalid("cli_usage", `${a} needs a value`);
      opts[a] = v;
      i++;
    } else if (a.startsWith("--")) return invalid("cli_usage", `unknown option ${a}`);
    else positional.push(a);
  }
  if (positional.length > 1) return invalid("cli_usage", "at most one candidate path");
  const committed = env.manifestPath ?? DEFAULT_MANIFEST;
  const inputs = {
    repoRoot: root,
    base: relative(root, at(opts["--base"] ?? committed)),
    candidate: relative(root, at(positional[0] ?? committed)),
    executions: opts["--executions"] ? relative(root, at(opts["--executions"])) : null,
  };
  const load = (p: string, what: string): { value?: unknown; error?: CliResult } => {
    try {
      return { value: JSON.parse(readFileSync(at(p), "utf8")) };
    } catch (e) {
      return { error: invalid("cli_input", `${what} ${p}: ${(e as Error).message}`, inputs) };
    }
  };
  const base = load(opts["--base"] ?? committed, "base");
  if (base.error) return base.error;
  const candidate = load(positional[0] ?? committed, "candidate");
  if (candidate.error) return candidate.error;
  let executions: unknown[] = [];
  if (opts["--executions"]) {
    const x = load(opts["--executions"], "executions");
    if (x.error) return x.error;
    if (!Array.isArray(x.value))
      return invalid("cli_input", "executions must be a JSON array of records", inputs);
    executions = x.value;
  }
  const readSource = (p: string) => {
    const abs = resolve(root, p);
    const rel = relative(root, abs);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(abs)
      ? readFileSync(abs, "utf8")
      : undefined;
  };
  const r: ImpactReport = analyzeImpact(base.value, candidate.value, {
    readSource,
    commit: opts["--commit"],
    resolveCommit: env.resolveCommit ?? gitResolveCommit(root),
    digest: sha256Hex,
    executions,
  });
  const out = { ...r, provenance: { ...r.provenance, inputs } };
  const code = !r.ok || r.release.decision === "block" ? 3 : r.release.decision === "operator_review" ? 2 : 0;
  return { code, stdout: `${JSON.stringify(out, null, 2)}\n` };
}
