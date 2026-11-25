import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The dashboard only talks to the read-only ops API (proxied) and, for revoke, the user's injected wallet.
export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  server: { proxy: { "/ops": process.env.OPS_API_URL ?? "http://127.0.0.1:8403" } },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
