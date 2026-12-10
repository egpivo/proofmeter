# Plugin bundle provenance

The committed bundles are produced by `node plugins/pack.mjs` (esbuild, deterministic: repeated packs of the same tree are byte-identical).

| | |
|---|---|
| Bundled source | `packages/mcp-server` and `packages/shared` as of `main` `df72e50` (the PR #53 branch changes no bundled source) |
| Previous pack | `1740312` (#43) |
| Bundles | `plugins/shared/dist/mcp-server.mjs`, `plugins/codex/server/mcp-server.mjs`, `plugins/claude-code/server/mcp-server.mjs` (identical) |
| SHA-256, previous | `47042aecee6cb23b3035e90ced6ca06d7fdd2aefdedc2d681e29b3bc875786bc` (2,503,078 bytes) |
| SHA-256, current | `ea192b2a5dad3482cf18b86cc8f19f2ac407e29ddfb447a8e3eb551f6a538fb4` (2,505,074 bytes) |
| `THIRD_PARTY_LICENSES.txt` | `027482be10c48bd8d3a42b1a3182941af66c80a87e2f7d4e139e3cfedc793728`, copied next to each bundle by `pack.mjs` |

Bundled source changes since `1740312`, and their effect on the local plugin:

- `agent.ts`: `advanceOrPending`. If confirming, verifying or claiming a signed payment fails (RPC or explorer error), the tool now returns the structured pending result with the original `requestId` and `txHash`, and records a `confirmation_interrupted` audit event, instead of a bare error. It never re-signs or pays again; `recover_payment` completes it.
- `agent.ts`: `signatureFuse` and `requestBudget` checks. Hosted-only options; the plugin does not set them, so they are no-ops here. The per-process `maxSignatures` fuse is unchanged.
- `journal.ts`: uses `transactionSync` when the database provides it (Durable Object). Node's `DatabaseSync` does not, so the plugin path is unchanged.
- `keystore-signer.ts`, `signer.ts`: the keystore signer's checks were moved into a shared `boundedSessionSigner` used by both keystore and hosted signers; same checks, same `kind: "keystore"`.
- `shared/outcome.ts`: `request_budget_exhausted` added to the retryable reasons (never produced by the plugin).

To check: `node plugins/pack.mjs && git status --short plugins` shows no changes on a clean checkout of this commit.
