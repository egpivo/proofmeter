// Impact (M2) of a candidate manifest against the committed one, as a JSON report on stdout.
// Usage: node scripts/impact.mjs [candidate.json] [--base base.json] [--commit sha] [--executions records.json]
// Relative paths resolve against the repository root. Run `pnpm --filter @proofmeter/shared build` first.
// Exit code: 0 allow / allow_with_notice, 2 operator_review, 3 block or invalid input. See src/node/impact-cli.ts.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runImpactCli } from "../dist/node/impact-cli.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const r = runImpactCli(process.argv.slice(2), { repoRoot });
process.stdout.write(r.stdout);
process.exit(r.code);
