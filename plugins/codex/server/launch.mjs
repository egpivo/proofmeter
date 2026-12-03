#!/usr/bin/env node
/**
 * Stdio launcher for the packaged ProofMeter MCP server (plugin path only).
 * Owner-approved live runs use packages/mcp-server/dist/main.js via --mcp-config, not this file.
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isolatePluginEnv, MIN_NODE, nodeMeetsMinimum } from "./plugin-env.mjs";

const runtime = process.argv[2];
if (runtime !== "claude" && runtime !== "codex") {
  console.error("proofmeter plugin: launch.mjs requires runtime argument claude|codex");
  process.exit(1);
}

if (!nodeMeetsMinimum()) {
  console.error(`proofmeter plugin: Node >= ${MIN_NODE.major}.${MIN_NODE.minor}.${MIN_NODE.patch} required`);
  process.exit(1);
}

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
try {
  if (runtime === "codex" && resolve(process.cwd()) !== resolve(pluginRoot)) {
    throw new Error(
      "proofmeter plugin: Codex cwd must resolve to the installed plugin root for relative server/launch.mjs",
    );
  }
  isolatePluginEnv(process.env, { runtime, home: homedir(), pluginRoot });
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

const bundled = join(dirname(fileURLToPath(import.meta.url)), "mcp-server.mjs");
await import(pathToFileURL(bundled).href);
