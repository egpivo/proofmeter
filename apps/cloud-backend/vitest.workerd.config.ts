/**
 * Opt-in: the hosted payment flow inside local workerd (Miniflare) against an isolated Anvil fork of Aevum.
 * Needs read access to the public Aevum RPC for the fork; skipped unless PM_AEVUM_FORK_RPC is set.
 *   PM_AEVUM_FORK_RPC=https://rpc-test.qday.info pnpm --filter @proofmeter/cloud-backend test:workerd
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/workerd/**/*.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
