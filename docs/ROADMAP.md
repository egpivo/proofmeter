# Roadmap

| Phase | Component | Summary |
|---|---|---|
| 1 ✅ | Core contracts | ServiceRegistry, PolicyVault, unit/fuzz/invariant tests, CI (this milestone) |
| 2 | Aevum deployment | Deploy, explorer-verify, record `deployments/aevum-testnet.json` |
| 3 | Provider API | HTTP 402 flow: quote `(serviceId, price, version, requestId)` → client `pay()` → server confirms `Receipt` by `requestId` before serving. x402-style unless an official Aevum facilitator is verified |
| 4 | MCP server | Tools `quote`, `pay`, `budget_status` wrapping a session key; one instance per runtime |
| 5 | Claude & Codex integration | Each runtime gets its own session key against the same vault; demo shared budget + independent revocation |
| 6 | Risk Attestor | Off-chain service that signs EIP-712 `RiskAttestation`s; consumes off-chain failed-request telemetry (failed txs leave no events); `dataWatermark` references the dataset version |
| 7 | Evidence CLI | Rebuild receipts from logs, cross-check registry version history, export evidence bundle |
| 8 | Owner dashboard | Budget, sessions, decaying accumulator, receipts |
| 9 | Demo & submission | Scripted demo, make repo public (owner approval required) |

## Non-goals (remain non-goals)
Cross-border trade · ML-based fraud prediction · graph analytics · service recommendation · purchasing-power analysis · Trellis/Signet integrations · post-quantum signatures · ERC-4337 as a dependency · upgradeable proxies.
