# Storage Layout

Generated from `forge inspect <Contract> storageLayout` (solc 0.8.24). Contracts are non-upgradeable; this layout is documentation, not an upgrade constraint.

## PolicyVault

Immutables (bytecode, no slot): `owner` (address), `token` (IERC20), `registry` (IServiceRegistry), plus EIP712's cached domain values.

| Slot | Off | Name | Type | Purpose |
|---|---|---|---|---|
| 0 | 0 | `_nameFallback` | string | OZ EIP712 (unused unless name > 31 bytes) |
| 1 | 0 | `_versionFallback` | string | OZ EIP712 |
| 2 | 0 | `_status` | uint256 | OZ ReentrancyGuard (storage-based; Aevum has no TSTORE) |
| 3 | 0 | `ownerCap` | uint256 | lifetime vault spending cap |
| 4 | 0 | `ownerSpent` | uint256 | lifetime vault spending; never decreases |
| 5 | 0 | `baseVelocityCap` | uint256 | tier-0 velocity cap (raw units) |
| 6 | 0 | `halfLife` | uint256 | accumulator half-life, seconds; 0 = unconfigured |
| 7 | 0 | `_accumulator` | uint256 | shared accumulator, UD60x18 of raw units, as of `_accLastUpdate` |
| 8 | 0 | `_accLastUpdate` | uint48 | timestamp of last accumulator write |
| 8 | 6 | `maxTier` | uint8 | highest tier an attestation may select |
| 8 | 7 | `attestor` | address | EIP-712 signer for RiskAttestation |
| 9 | 0 | `attestorEpoch` | uint64 | **Phase 1.1.** Bumped by every `setAttestor`; must match the signed payload |
| 10 | 0 | `tierVelocityCap` | mapping(uint8 ⇒ uint256) | caps for tiers ≥ 1 |
| 11 | 0 | `_sessions` | mapping(address ⇒ Session) | per-key session state |
| 12 | 0 | `_allowed` | mapping(address ⇒ mapping(uint64 ⇒ mapping(bytes32 ⇒ bool))) | allowlist keyed by (key, generation, serviceId) |
| 13 | 0 | `_usedRequestIds` | mapping(bytes32 ⇒ bool) | vault-lifetime replay protection |

Phase 1.1 change: `attestorEpoch` was inserted at slot 9 (slot 8 has only 5 free bytes), so the mappings each moved down one slot (9–12 → 10–13). That is harmless: the contracts are not upgradeable and nothing had been deployed at the time of that change (first deployment: 2026-11-23, after Phase 1.1).

`Session` struct (4 slots): `perTxCap` uint256 · `sessionCap` uint256 · `spent` uint256 · {`expiry` uint48, `generation` uint64, `revoked` bool} packed.

## ServiceRegistry

| Slot | Name | Type | Purpose |
|---|---|---|---|
| 0 | `_services` | mapping(bytes32 ⇒ Service) | service records |

`Service` struct (3 slots): {`provider` address, `version` uint32, `active` bool} packed · `payee` address · `pricePerCall` uint256.
