// Impact (M2) of a candidate manifest against the committed one, as a JSON report on stdout.
// Usage: node scripts/impact.mjs [candidate.json] [--base base.json] [--commit sha] [--executions records.json]
// Execution records (backfill runs, conformance runs) count only if bound to --commit and the candidate digest.
// Run `pnpm --filter @proofmeter/shared build` first. Evidence is checked against the working tree.
// Exit code: 0 allow / allow_with_notice, 2 operator_review, 3 block or invalid input.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeImpact } from "../dist/compat/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const committed = resolve(here, "../compat/proofmeter.manifest.json");
const args = process.argv.slice(2);
const bi = args.indexOf("--base");
const basePath = bi >= 0 ? args.splice(bi, 2)[1] : committed;
const ci = args.indexOf("--commit");
const commit = ci >= 0 ? args.splice(ci, 2)[1] : undefined;
const xi = args.indexOf("--executions");
const executions = xi >= 0 ? JSON.parse(readFileSync(args.splice(xi, 2)[1], "utf8")) : [];
const candidatePath = args[0] ?? committed;
const readSource = (p) => {
  const abs = resolve(repoRoot, p);
  return abs.startsWith(`${repoRoot}/`) && existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
};
const load = (p) => JSON.parse(readFileSync(p, "utf8"));
const r = analyzeImpact(load(basePath), load(candidatePath), { readSource, commit, executions });
console.log(JSON.stringify(r, null, 2));
process.exit(!r.ok || r.release.decision === "block" ? 3 : r.release.decision === "operator_review" ? 2 : 0);
