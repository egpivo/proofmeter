// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title IPolicyVault
/// @notice Owner-controlled tUSD8 budget shared by multiple EOA session keys. All amounts are raw ERC-20 units.
interface IPolicyVault {
    // ---------------------------------------------------------------- structs
    /// @notice EIP-712 signed risk attestation. Never authorizes a payment on its own; it can only select a
    ///         velocity tier that the Owner has already permitted.
    struct RiskAttestation {
        address session;
        uint8 tier;
        uint48 issuedAt; // validUntil - issuedAt must be <= MAX_ATTESTATION_TTL (1 hour)
        uint48 validUntil; // inclusive
        bytes32 dataWatermark;
        uint64 sessionNonce; // must equal the session's current generation
        uint64 attestorEpoch; // must equal the vault's current attestorEpoch
    }

    struct SessionView {
        uint256 perTxCap;
        uint256 sessionCap;
        uint256 spent;
        uint48 expiry;
        uint64 generation;
        bool revoked;
    }

    // ----------------------------------------------------------------- errors
    error UnauthorizedOwner();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidSession();
    error SessionExpired();
    error SessionRevoked();
    error SessionStillActive();
    error InvalidSessionConfig();
    error InvalidExpiry();
    error EmptyAllowlist();
    error ServiceNotAllowed();
    error ServiceUnavailable();
    error PriceMismatch();
    error ServiceVersionMismatch();
    error PerTxCapExceeded();
    error SessionCapExceeded();
    error OwnerCapExceeded();
    error OwnerCapBelowSpent();
    error VelocityCapExceeded();
    error VelocityNotConfigured();
    error InvalidVelocityCap();
    error InvalidHalfLife();
    error InvalidTier();
    error DuplicateRequestId();
    error InsufficientVaultBalance();
    error InvalidPayee();
    error TokenTransferMismatch();

    // ----------------------------------------------------------------- events
    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event OwnerCapSet(uint256 cap);
    event VelocitySet(uint256 baseCap, uint256 halfLife);
    event TierVelocityCapSet(uint8 indexed tier, uint256 cap);
    event MaxTierSet(uint8 maxTier);
    event AttestorSet(address indexed attestor, uint64 indexed epoch);
    event SessionCreated(
        address indexed key,
        uint64 indexed generation,
        uint256 perTxCap,
        uint256 sessionCap,
        uint48 expiry,
        bytes32[] allowedServiceIds
    );
    event SessionKeyRevoked(address indexed key, uint64 indexed generation);

    /// @notice Authoritative on-chain payment record. Proves the transfer and the policy state under which it
    ///         was authorized; it does NOT prove that the provider delivered correct API data.
    event Receipt(
        address owner,
        address indexed session,
        bytes32 indexed serviceId,
        bytes32 indexed requestId,
        address payee,
        uint256 amount,
        uint32 serviceVersion,
        uint8 appliedTier,
        bytes32 dataWatermark,
        uint64 sessionGeneration,
        uint256 timestamp
    );

    // ---------------------------------------------------------- owner: funds
    function deposit(uint256 amount) external;
    function withdraw(uint256 amount) external;

    // -------------------------------------------------------- owner: policy
    function setOwnerCap(uint256 cap) external;
    function setVelocity(uint256 baseCap, uint256 halfLife) external;
    function setTierVelocityCap(uint8 tier, uint256 cap) external;
    function setMaxTier(uint8 maxTier) external;
    function setAttestor(address attestor) external;

    // ------------------------------------------------------ owner: sessions
    function createSession(
        address key,
        uint256 perTxCap,
        uint256 sessionCap,
        uint48 expiry,
        bytes32[] calldata allowedServiceIds
    ) external;
    function revokeSession(address key) external;

    // ------------------------------------------------------------- payments
    function pay(
        bytes32 serviceId,
        bytes32 requestId,
        uint256 expectedPrice,
        uint32 expectedServiceVersion,
        RiskAttestation calldata attestation,
        bytes calldata signature
    ) external;

    // ----------------------------------------------------------------- views
    function owner() external view returns (address);
    function ownerCap() external view returns (uint256);
    function ownerSpent() external view returns (uint256);
    function attestorEpoch() external view returns (uint64);
    function currentAccumulator() external view returns (uint256 accUD60x18);
    function getSession(address key) external view returns (SessionView memory);
    function isServiceAllowed(address key, bytes32 serviceId) external view returns (bool);
    function isRequestIdUsed(bytes32 requestId) external view returns (bool);
    function effectiveTier(RiskAttestation calldata attestation, bytes calldata signature, address sessionKey)
        external
        view
        returns (uint8 tier);
    function hashAttestation(RiskAttestation calldata attestation) external view returns (bytes32);
}
