# Contract Interfaces

All monetary values are **raw ERC-20 units** (tUSD8: 6 decimals, so `1_000_000` = 1 tUSD8). Solidity `0.8.24`, `evm_version = shanghai`.

## ServiceRegistry (`contracts/src/ServiceRegistry.sol`)

| Function | Auth | Behavior / reverts |
|---|---|---|
| `registerService(bytes32 serviceId, address payee, uint256 pricePerCall)` | anyone (becomes provider) | version = 1, active. `ZeroServiceId`, `ZeroPayee`, `InvalidPrice` (price 0), `ServiceAlreadyRegistered` (ids are globally unique, including deactivated ones) |
| `updateService(bytes32, address payee, uint256 pricePerCall)` | registering provider | sets payee & price, `version += 1`. `ServiceNotFound`, `NotServiceProvider`, `ServiceInactive`, `ZeroPayee`, `InvalidPrice` |
| `deactivateService(bytes32)` | registering provider | permanent. `ServiceNotFound`, `NotServiceProvider`, `ServiceInactive` |
| `getService(bytes32) view → (provider, payee, pricePerCall, version, active)` | — | zeroes for unknown id |

Events: `ServiceRegistered(id↑, provider↑, payee, price, version)`, `ServiceUpdated(id↑, provider↑, payee, price, version)`, `ServiceDeactivated(id↑, provider↑, version)`.

## PolicyVault (`contracts/src/PolicyVault.sol`)

Constructor `(IERC20 token, IServiceRegistry registry)`; `msg.sender` becomes the immutable `owner`. Reverts `ZeroAddress`. EIP-712 domain: name `"ProofMeter PolicyVault"`, version `"1"`, chainId, verifyingContract = vault.

### Owner functions (all revert `UnauthorizedOwner` for any other caller)
| Function | Behavior / reverts |
|---|---|
| `deposit(uint256 amount)` | `safeTransferFrom(owner → vault)`. Does **not** change `ownerCap`. Owner balance must fall and vault balance must rise by exactly `amount`, else `TokenTransferMismatch`. `ZeroAmount` |
| `withdraw(uint256 amount)` | `safeTransfer(vault → owner)`. Vault balance must fall and owner balance must rise by exactly `amount`, else `TokenTransferMismatch`. `ZeroAmount`, `InsufficientVaultBalance` |
| `setOwnerCap(uint256 cap)` | lifetime cap. `OwnerCapBelowSpent` if `cap < ownerSpent` |
| `setVelocity(uint256 baseCap, uint256 halfLife)` | tier-0 cap + half-life (s); checkpoints accumulator first. `InvalidHalfLife` (0 or > 365 days), `InvalidVelocityCap` (> 1e36) |
| `setTierVelocityCap(uint8 tier, uint256 cap)` | tiers 1..255. `InvalidTier` (tier 0), `InvalidVelocityCap` |
| `setMaxTier(uint8)` | highest tier an attestation may select (0 disables attestations) |
| `setAttestor(address)` | `address(0)` disables attestations. **Every call increments `attestorEpoch`** (even re-setting the same address), invalidating all outstanding attestations |
| `createSession(address key, uint256 perTxCap, uint256 sessionCap, uint48 expiry, bytes32[] allowedServiceIds)` | new generation, spent = 0. `ZeroAddress`, `InvalidSessionConfig` (perTxCap 0, sessionCap < perTxCap, zero service id), `InvalidExpiry` (≤ now), `EmptyAllowlist`, `SessionStillActive` (existing un-revoked, un-expired session) |
| `revokeSession(address key)` | immediate. `InvalidSession` (never created), `SessionRevoked` (already) |

### Session function
`pay(bytes32 serviceId, bytes32 requestId, uint256 expectedPrice, uint32 expectedServiceVersion, RiskAttestation attestation, bytes signature)` — caller must be a session key. Check order and errors:

| # | Check | Error |
|---|---|---|
| 1 | session exists | `InvalidSession` |
| 2 | not revoked | `SessionRevoked` |
| 3 | `block.timestamp < expiry` | `SessionExpired` |
| 4 | service exists & active | `ServiceUnavailable` (also `InvalidPayee` if payee == vault) |
| 5 | in allowlist of current generation | `ServiceNotAllowed` |
| 6 | price == expectedPrice | `PriceMismatch` |
| 7 | version == expectedServiceVersion | `ServiceVersionMismatch` |
| 8 | price ≤ perTxCap | `PerTxCapExceeded` |
| 9 | spent + price ≤ sessionCap | `SessionCapExceeded` |
| 10 | ownerSpent + price ≤ ownerCap | `OwnerCapExceeded` |
| 11 | decayed acc + price ≤ cap(tier) | `VelocityNotConfigured`, `VelocityCapExceeded` |
| 12 | requestId unused (vault lifetime) | `DuplicateRequestId` |
| 13 | vault balance ≥ price | `InsufficientVaultBalance` |
| 15 | effects committed (before transfer, CEI) | — |
| 14 | transfer; exact delta check | `SafeERC20FailedOperation`, `TokenTransferMismatch` |
| 16 | emit `Receipt` | — |

### RiskAttestation (EIP-712)
```
RiskAttestation(address session,uint8 tier,uint48 issuedAt,uint48 validUntil,bytes32 dataWatermark,uint64 sessionNonce,uint64 attestorEpoch)
```
Applied tier = `tier` only if **all** of these hold:
- an attestor is set and the signature is non-empty
- `session == msg.sender`
- `sessionNonce` equals the session's current generation
- `attestorEpoch` equals the vault's current `attestorEpoch`
- `issuedAt ≤ block.timestamp ≤ validUntil` (both ends inclusive)
- `validUntil − issuedAt ≤ MAX_ATTESTATION_TTL` (1 hour)
- `1 ≤ tier ≤ maxTier`
- `tryRecover` succeeds and the recovered signer equals the attestor

Otherwise the payment uses tier 0, and the Receipt records watermark `0x0`.

An attestation is a short-lived, session-level risk certificate. It can be reused for several payments within its ≤ 1 h window, but it only selects a tier; it never authorizes a payment on its own. Because the lifetime is measured from `issuedAt`, a signer can't create an attestation that stays usable for longer than an hour.

### Views
`owner()`, `token()`, `registry()`, `ownerCap()`, `ownerSpent()`, `baseVelocityCap()`, `halfLife()`, `maxTier()`, `attestor()`, `tierVelocityCap(uint8)`, `currentAccumulator() → UD60x18 raw (units·1e18)`, `getSession(key) → SessionView`, `isServiceAllowed(key, id)` (current generation), `isRequestIdUsed(id)`, `effectiveTier(att, sig, key)`, `hashAttestation(att)`, `domainSeparator()`, `attestorEpoch()`, constants `RISK_ATTESTATION_TYPEHASH`, `MAX_VELOCITY_CAP = 1e36`, `MAX_HALF_LIFE = 365 days`, `MAX_ATTESTATION_TTL = 1 hours`.

### Events
`Deposited(owner↑, amount)`, `Withdrawn(owner↑, amount)`, `OwnerCapSet(cap)`, `VelocitySet(baseCap, halfLife)`, `TierVelocityCapSet(tier↑, cap)`, `MaxTierSet(maxTier)`, `AttestorSet(attestor↑, epoch↑)`, `SessionCreated(key↑, generation↑, perTxCap, sessionCap, expiry, allowedServiceIds)`, `SessionKeyRevoked(key↑, generation↑)`,
`Receipt(owner, session↑, serviceId↑, requestId↑, payee, amount, serviceVersion, appliedTier, dataWatermark, sessionGeneration, timestamp)`.

`owner` is not indexed (constant per vault — filter by emitting address instead); `requestId` is indexed for evidence lookup.
