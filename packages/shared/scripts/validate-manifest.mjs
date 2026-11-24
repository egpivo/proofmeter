// Validates compat/proofmeter.manifest.json (structure, references and source evidence) with the built
// validator. Run `pnpm --filter @proofmeter/shared build` first. Exit code 1 on any error.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest } from "../dist/compat/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const file = resolve(here, "../compat/proofmeter.manifest.json");
const readSource = (p) => {
  const abs = resolve(repoRoot, p);
  return abs.startsWith(`${repoRoot}/`) && existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
};
const r = validateManifest(JSON.parse(readFileSync(file, "utf8")), { readSource });
for (const e of r.errors) console.log(`ERROR   ${e.at}: [${e.code}] ${e.message}`);
for (const w of r.warnings) console.log(`WARNING ${w.at}: [${w.code}] ${w.message}`);
const m = r.manifest;
console.log(
  `${r.ok ? "VALID" : "INVALID"}: ${m?.components.length ?? 0} components, ${m?.interfaces.length ?? 0} interfaces, ` +
    `${m?.boundaries.length ?? 0} boundaries, ${m?.components.reduce((n, c) => n + c.effects.length, 0) ?? 0} effects; ` +
    `${r.errors.length} errors, ${r.warnings.length} warnings`,
);
process.exit(r.ok ? 0 : 1);
