import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The dashboard only talks to the read-only ops API (proxied) and, for revoke, the user's injected wallet.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  // Multi-tenant mode: TENANT_API_URL serves both /api (onboarding) and /ops (the caller's own vault), same origin.
  server: {
    proxy: process.env.TENANT_API_URL
      ? { "/api": process.env.TENANT_API_URL, "/ops": process.env.TENANT_API_URL }
      : { "/ops": process.env.OPS_API_URL ?? "http://127.0.0.1:8403" },
  },
  test: { include: ["test/**/*.test.ts", "test/**/*.test.tsx"], environment: "node" },
});
