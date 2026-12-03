/**
 * Records the Owner Dashboard with Playwright for the demo video (read-only: it only loads and
 * screenshots the page; it never clicks Revoke, connects a wallet, or calls any payment API).
 *
 *   pnpm --filter @proofmeter/integration-tests record:dashboard -- [--url http://localhost:5173] [--seconds 600] [--headed]
 *
 * Output (PROOFMETER_DEMO_EVIDENCE_DIR, default ~/proofmeter-audit/dashboard-<RUN_ID>, mode 0700):
 *   video/*.webm      full-page recording, 1440x900
 *   shot-NNN.png      full-page screenshot every 15 s (the dashboard refreshes every 15 s)
 *   meta.json         url, start and stop time
 * Ctrl-C (or --seconds elapsing) closes the browser so the video file is finalized.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const url = arg("--url") ?? "http://localhost:5173";
const seconds = Number(arg("--seconds") ?? "0");
const headed = process.argv.includes("--headed");
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(url)) {
  throw new Error("--url must be a local dashboard URL, e.g. http://localhost:5173");
}
if (!Number.isFinite(seconds) || seconds < 0) throw new Error("--seconds must be >= 0 (0 = until Ctrl-C)");

const runId = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z");
const out =
  process.env.PROOFMETER_DEMO_EVIDENCE_DIR ?? join(homedir(), "proofmeter-audit", `dashboard-${runId}`);
mkdirSync(out, { recursive: true, mode: 0o700 });
const meta: Record<string, unknown> = { runId, url, startedAt: new Date().toISOString() };

const browser = await chromium.launch({ headless: !headed });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: join(out, "video"), size: { width: 1440, height: 900 } },
});
const page = await context.newPage();
await page.goto(url, { waitUntil: "networkidle" });
console.log(`[record] recording ${url} -> ${out}`);

let n = 0;
let stopping = false;
const shoot = async () => {
  if (stopping) return;
  const file = join(out, `shot-${String(++n).padStart(3, "0")}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
  console.log(`[record] ${file}`);
};
await shoot();
const timer = setInterval(shoot, 15_000);

const stop = async () => {
  if (stopping) return;
  await shoot();
  stopping = true;
  clearInterval(timer);
  await context.close();
  await browser.close();
  meta.stoppedAt = new Date().toISOString();
  meta.screenshots = n;
  writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 2));
  console.log(`[record] stopped; video in ${join(out, "video")}`);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (seconds > 0) setTimeout(stop, seconds * 1000);
