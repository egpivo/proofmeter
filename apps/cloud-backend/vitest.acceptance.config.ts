/**
 * Acceptance: the EXISTING tenant / provider-api / ops-indexer test suites, unchanged, run against the cloud
 * runtime adapters (fastify -> src/shims/fastify.ts; node:sqlite -> src/shims/sqlite.ts with the Durable
 * Object storage rules emulated; node:fs -> src/shims/fs.ts with virtual database files). See
 * test/setup-cloud-runtime.ts; test/adapters.test.ts proves the adapters are really in use.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here("../.."),
  // bare "fastify" is resolved per importing package, so a vi.mock in the setup file would not match it
  resolve: { conditions: ["source"], alias: { fastify: here("./src/shims/fastify.ts") } },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: [
      "packages/tenant/test/**/*.test.ts",
      "packages/provider-api/test/**/*.test.ts",
      "packages/ops-indexer/test/**/*.test.ts",
      "apps/cloud-backend/test/**/*.test.ts",
    ],
    setupFiles: [here("./test/setup-cloud-runtime.ts")],
    // Not applicable to the cloud runtime (no host processes or POSIX files); Durable Object equivalents are
    // in test/adapters.test.ts:
    //  - "SIGKILL": kills a child OS process mid-transaction (DO: transactionSync atomicity on throw).
    //  - "F1 database file permissions": POSIX modes of SQLite files (DO: no files; account access control).
    //  - "store level: 8 days": the test harness issues its own BEGIN/COMMIT for bulk inserts (DO: atomic()).
    testNamePattern: /^(?!.*(SIGKILL|F1 database file permissions|store level: 8 days)).*$/,
    server: { deps: { inline: [/packages\/(shared|tenant|provider-api|ops-indexer)\//] } },
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
