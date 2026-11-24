# Roadmap

| Phase | Component | Status |
|---|---|---|
| 1 | Core contracts: ServiceRegistry, PolicyVault, unit/fuzz/invariant tests | ✅ |
| 2 | Aevum Testnet deployment and on-chain smoke test | ✅ ([DEPLOYMENT](DEPLOYMENT.md)) |
| 3 | Application layer: Provider API (x402-style HTTP 402), MCP server (Claude/Codex), ops indexer, Owner Dashboard | ✅ on local anvil. Live Aevum signing disabled pending Owner approval |
| next | Live Aevum run of the Phase 3 flow | Needs Owner approval, a raised owner cap and a keystore-backed signer |
| post-MVP | Risk Attestor (EIP-712 tiers from off-chain telemetry). Hackathon MVP is tier 0 only | Not started |
| later | Standalone Evidence CLI | Not started (placeholder in `packages/evidence-cli`) |

## Future directions (not Phase 3 items)
- **Agent-to-Agent Identity**
- **Evidence-based Trust**
- **Independent Verifiers**
- **Reputation and Accountability**

## Non-goals (remain non-goals)
- Cross-border trade
- ML-based fraud prediction
- Graph analytics
- Service recommendation
- Purchasing-power analysis
- Trellis/Signet integrations
- Post-quantum signatures
- ERC-4337 as a dependency
- Upgradeable proxies
