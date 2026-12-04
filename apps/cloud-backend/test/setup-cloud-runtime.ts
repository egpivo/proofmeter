// Every module in the acceptance run (code under test AND the tests themselves, which also open the
// databases) gets the cloud runtime adapters instead of node:sqlite / node:fs (fastify: alias in the config).
import { vi } from "vitest";

vi.mock("node:sqlite", () => import("../src/shims/sqlite.js"));
vi.mock("node:fs", () => import("../src/shims/fs.js"));
vi.mock("fs", () => import("../src/shims/fs.js"));
