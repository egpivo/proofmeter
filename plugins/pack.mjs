#!/usr/bin/env node
/**
 * Bundle packages/mcp-server/src/main.ts (existing entry) into each plugin's server/
 * so node can launch it without the pnpm workspace. Does not change payment logic.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const repo = dirname(root);
const entry = join(repo, "packages/mcp-server/src/main.ts");
const launchSrc = join(root, "shared/launch.mjs");
const skillSrc = join(root, "shared/skills/proofmeter-usage/SKILL.md");
const targets = [join(root, "claude-code/server"), join(root, "codex/server")];

const outfile = join(root, "shared/dist/mcp-server.mjs");
mkdirSync(dirname(outfile), { recursive: true });

await esbuild.build({
  absWorkingDir: repo,
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  packages: "bundle",
  logLevel: "info",
});

const bundle = readFileSync(outfile, "utf8");
if (/process\.env\.PROOFMETER_ENABLE_LIVE_SIGNING\s*=/.test(bundle)) {
  throw new Error("pack: bundled server must not assign PROOFMETER_ENABLE_LIVE_SIGNING");
}
if (bundle.includes("createRequire") && bundle.includes("__pmCreateRequire")) {
  throw new Error("pack: refuse createRequire banner (unexpected module resolution)");
}

const envSrc = join(root, "shared/plugin-env.mjs");
const licensesSrc = join(root, "shared/THIRD_PARTY_LICENSES.txt");
for (const dir of targets) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(outfile, join(dir, "mcp-server.mjs"));
  cpSync(launchSrc, join(dir, "launch.mjs"));
  cpSync(envSrc, join(dir, "plugin-env.mjs"));
  cpSync(licensesSrc, join(dir, "THIRD_PARTY_LICENSES.txt"));
}

for (const plugin of ["claude-code", "codex"]) {
  const dest = join(root, plugin, "skills/proofmeter-usage/SKILL.md");
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(skillSrc));
}

console.error(`packed ${outfile} -> ${targets.join(", ")}`);
