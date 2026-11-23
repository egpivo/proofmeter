// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {UD60x18, ud, exp2, convert} from "@prb/math/src/UD60x18.sol";
import {uEXP2_MAX_INPUT} from "@prb/math/src/ud60x18/Constants.sol";

import {IPolicyVault} from "./interfaces/IPolicyVault.sol";
import {IServiceRegistry} from "./interfaces/IServiceRegistry.sol";

/// @title PolicyVault
/// @notice One vault per Owner. The Owner funds it with tUSD8 and authorizes several EOA session keys (e.g. one
///         per AI runtime). Every session spends from the same budget and is constrained on-chain by:
///         per-tx cap, lifetime session cap, expiry, service allowlist, the Owner's lifetime cap and ONE
///         Owner-wide exponentially decaying velocity accumulator shared by all sessions.
/// @dev Non-upgradeable. Assumes a standard ERC-20 (no fee-on-transfer / rebasing); this is enforced at runtime by
///      checking exact balance deltas on every outgoing payment.
contract PolicyVault is IPolicyVault, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------- constants
    bytes32 public constant RISK_ATTESTATION_TYPEHASH = keccak256(
        "RiskAttestation(address session,uint8 tier,uint48 issuedAt,uint48 validUntil,bytes32 dataWatermark,uint64 sessionNonce,uint64 attestorEpoch)"
    );
    /// @notice Upper bound for any velocity cap (raw token units); keeps `convert(cap)` far from UD60x18 overflow.
    uint256 public constant MAX_VELOCITY_CAP = 1e36;
    uint256 public constant MAX_HALF_LIFE = 365 days;
    /// @notice Maximum attestation lifetime (`validUntil - issuedAt`).
    uint256 public constant MAX_ATTESTATION_TTL = 1 hours;

    // ------------------------------------------------------------ immutables
    address public immutable owner;
    IERC20 public immutable token;
    IServiceRegistry public immutable registry;

    // ---------------------------------------------------------------- storage
    struct Session {
        uint256 perTxCap;
        uint256 sessionCap;
        uint256 spent;
        uint48 expiry;
        uint64 generation; // 0 = never created; incremented on every (re)creation
        bool revoked;
    }

    uint256 public ownerCap;
    uint256 public ownerSpent;

    uint256 public baseVelocityCap; // tier-0 cap, raw token units
    uint256 public halfLife; // seconds; 0 = velocity not configured
    uint256 private _accumulator; // UD60x18 representation of raw token units, as of _accLastUpdate
    uint48 private _accLastUpdate;

    uint8 public maxTier;
    address public attestor;
    uint64 public attestorEpoch; // incremented by every setAttestor call
    mapping(uint8 tier => uint256 cap) public tierVelocityCap; // tiers >= 1

    mapping(address key => Session) private _sessions;
    mapping(address key => mapping(uint64 generation => mapping(bytes32 serviceId => bool))) private _allowed;
    mapping(bytes32 requestId => bool) private _usedRequestIds;

    // -------------------------------------------------------------- modifiers
    modifier onlyOwner() {
        _onlyOwner();
        _;
    }

    function _onlyOwner() private view {
        if (msg.sender != owner) revert UnauthorizedOwner();
    }

    constructor(IERC20 token_, IServiceRegistry registry_) EIP712("ProofMeter PolicyVault", "1") {
        if (address(token_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        owner = msg.sender;
        token = token_;
        registry = registry_;
    }

    // ================================================================ funds
    /// @notice Owner -> vault. Reverts `TokenTransferMismatch` unless both balances move by exactly `amount`.
    function deposit(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 ownerBefore = token.balanceOf(msg.sender);
        uint256 vaultBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        _requireExactDelta(
            ownerBefore, token.balanceOf(msg.sender), vaultBefore, token.balanceOf(address(this)), amount
        );
        emit Deposited(msg.sender, amount);
    }

    /// @notice Vault -> owner. Reverts `TokenTransferMismatch` unless both balances move by exactly `amount`.
    function withdraw(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 vaultBefore = token.balanceOf(address(this));
        if (vaultBefore < amount) revert InsufficientVaultBalance();
        uint256 ownerBefore = token.balanceOf(msg.sender);
        token.safeTransfer(msg.sender, amount);
        _requireExactDelta(
            vaultBefore, token.balanceOf(address(this)), ownerBefore, token.balanceOf(msg.sender), amount
        );
        emit Withdrawn(msg.sender, amount);
    }

    // =============================================================== policy
    /// @notice Lifetime cumulative cap. Never resets; cannot be set below what has already been spent.
    function setOwnerCap(uint256 cap) external onlyOwner {
        if (cap < ownerSpent) revert OwnerCapBelowSpent();
        ownerCap = cap;
        emit OwnerCapSet(cap);
    }

    /// @notice Sets the tier-0 velocity cap and the accumulator half-life. The accumulator is checkpointed under
    ///         the previous half-life first, so a half-life change never retroactively rewrites past decay.
    function setVelocity(uint256 baseCap, uint256 halfLife_) external onlyOwner {
        if (halfLife_ == 0 || halfLife_ > MAX_HALF_LIFE) revert InvalidHalfLife();
        if (baseCap > MAX_VELOCITY_CAP) revert InvalidVelocityCap();
        _accumulator = UD60x18.unwrap(_decayedAccumulator());
        _accLastUpdate = uint48(block.timestamp);
        baseVelocityCap = baseCap;
        halfLife = halfLife_;
        emit VelocitySet(baseCap, halfLife_);
    }

    function setTierVelocityCap(uint8 tier, uint256 cap) external onlyOwner {
        if (tier == 0) revert InvalidTier(); // tier 0 is controlled by setVelocity
        if (cap > MAX_VELOCITY_CAP) revert InvalidVelocityCap();
        tierVelocityCap[tier] = cap;
        emit TierVelocityCapSet(tier, cap);
    }

    function setMaxTier(uint8 maxTier_) external onlyOwner {
        maxTier = maxTier_;
        emit MaxTierSet(maxTier_);
    }

    /// @notice The attestor can only sign tier selections; it has no role in any fund-moving or policy function.
    ///         Every call (including re-setting the same address) bumps `attestorEpoch`, which is part of the signed
    ///         payload, so every attestation issued before the call is invalidated.
    function setAttestor(address attestor_) external onlyOwner {
        attestor = attestor_; // address(0) disables attestations (everything is tier 0)
        uint64 epoch = attestorEpoch + 1;
        attestorEpoch = epoch;
        emit AttestorSet(attestor_, epoch);
    }

    // ============================================================= sessions
    function createSession(
        address key,
        uint256 perTxCap,
        uint256 sessionCap,
        uint48 expiry,
        bytes32[] calldata allowedServiceIds
    ) external onlyOwner {
        if (key == address(0)) revert ZeroAddress();
        if (perTxCap == 0 || sessionCap < perTxCap) revert InvalidSessionConfig();
        if (expiry <= block.timestamp) revert InvalidExpiry();
        if (allowedServiceIds.length == 0) revert EmptyAllowlist();

        Session storage s = _sessions[key];
        if (s.generation != 0 && !s.revoked && block.timestamp < s.expiry) revert SessionStillActive();

        uint64 gen = s.generation + 1;
        s.perTxCap = perTxCap;
        s.sessionCap = sessionCap;
        s.spent = 0;
        s.expiry = expiry;
        s.generation = gen;
        s.revoked = false;

        mapping(bytes32 => bool) storage allow = _allowed[key][gen];
        for (uint256 i; i < allowedServiceIds.length; ++i) {
            if (allowedServiceIds[i] == bytes32(0)) revert InvalidSessionConfig();
            allow[allowedServiceIds[i]] = true;
        }
        emit SessionCreated(key, gen, perTxCap, sessionCap, expiry, allowedServiceIds);
    }

    function revokeSession(address key) external onlyOwner {
        Session storage s = _sessions[key];
        if (s.generation == 0) revert InvalidSession();
        if (s.revoked) revert SessionRevoked();
        s.revoked = true;
        emit SessionKeyRevoked(key, s.generation);
    }

    // ============================================================== payment
    struct PaymentContext {
        address payee;
        uint256 amount;
        uint32 serviceVersion;
        uint8 tier;
        bytes32 watermark;
        uint64 generation;
    }

    function pay(
        bytes32 serviceId,
        bytes32 requestId,
        uint256 expectedPrice,
        uint32 expectedServiceVersion,
        RiskAttestation calldata attestation,
        bytes calldata signature
    ) external nonReentrant {
        PaymentContext memory ctx = _authorize(
            serviceId, requestId, expectedPrice, expectedServiceVersion, attestation, signature
        );

        // 14. interaction with exact-delta verification (effects already committed in _authorize)
        _transferExact(ctx.payee, ctx.amount);

        // 16. receipt
        emit Receipt(
            owner,
            msg.sender,
            serviceId,
            requestId,
            ctx.payee,
            ctx.amount,
            ctx.serviceVersion,
            ctx.tier,
            ctx.watermark,
            ctx.generation,
            block.timestamp
        );
    }

    /// @dev Runs checks 1-13 in specification order, then commits all effects (step 15) before any token
    ///      interaction (checks-effects-interactions). A later revert in `pay` rolls everything back atomically.
    function _authorize(
        bytes32 serviceId,
        bytes32 requestId,
        uint256 expectedPrice,
        uint32 expectedServiceVersion,
        RiskAttestation calldata attestation,
        bytes calldata signature
    ) private returns (PaymentContext memory ctx) {
        Session storage s = _sessions[msg.sender];
        // 1-3. session state
        if (s.generation == 0) revert InvalidSession();
        if (s.revoked) revert SessionRevoked();
        if (block.timestamp >= s.expiry) revert SessionExpired();
        ctx.generation = s.generation;

        // 4-7. service availability, allowlist (scoped to generation), price/version confirmation
        _checkService(ctx, serviceId, expectedPrice, expectedServiceVersion);
        uint256 price = ctx.amount;

        // 8-10. spending limits
        if (price > s.perTxCap) revert PerTxCapExceeded();
        uint256 newSessionSpent = s.spent + price;
        if (newSessionSpent > s.sessionCap) revert SessionCapExceeded();
        uint256 newOwnerSpent = ownerSpent + price;
        if (newOwnerSpent > ownerCap) revert OwnerCapExceeded();

        // 11. shared Owner-wide velocity accumulator
        (ctx.tier, ctx.watermark) = _resolveTier(attestation, signature, msg.sender, ctx.generation);
        uint256 newAcc = _checkVelocity(price, ctx.tier);

        // 12-13. replay and solvency
        if (_usedRequestIds[requestId]) revert DuplicateRequestId();
        if (token.balanceOf(address(this)) < price) revert InsufficientVaultBalance();

        // 15. effects
        _usedRequestIds[requestId] = true;
        s.spent = newSessionSpent;
        ownerSpent = newOwnerSpent;
        _accumulator = newAcc;
        _accLastUpdate = uint48(block.timestamp);
    }

    function _checkService(
        PaymentContext memory ctx,
        bytes32 serviceId,
        uint256 expectedPrice,
        uint32 expectedServiceVersion
    ) private view {
        (address provider, address payee, uint256 price, uint32 version, bool active) = registry.getService(serviceId);
        if (provider == address(0) || !active) revert ServiceUnavailable();
        if (payee == address(this)) revert InvalidPayee();
        if (!_allowed[msg.sender][ctx.generation][serviceId]) revert ServiceNotAllowed();
        if (price != expectedPrice) revert PriceMismatch();
        if (version != expectedServiceVersion) revert ServiceVersionMismatch();
        ctx.payee = payee;
        ctx.amount = price;
        ctx.serviceVersion = version;
    }

    // ================================================================ views
    /// @notice Owner-wide accumulator decayed to the current block timestamp (UD60x18, i.e. raw units * 1e18).
    function currentAccumulator() external view returns (uint256) {
        return UD60x18.unwrap(_decayedAccumulator());
    }

    function getSession(address key) external view returns (SessionView memory v) {
        Session storage s = _sessions[key];
        v = SessionView({
            perTxCap: s.perTxCap,
            sessionCap: s.sessionCap,
            spent: s.spent,
            expiry: s.expiry,
            generation: s.generation,
            revoked: s.revoked
        });
    }

    /// @notice Allowlist of the key's *current* generation.
    function isServiceAllowed(address key, bytes32 serviceId) external view returns (bool) {
        return _allowed[key][_sessions[key].generation][serviceId];
    }

    function isRequestIdUsed(bytes32 requestId) external view returns (bool) {
        return _usedRequestIds[requestId];
    }

    /// @notice Tier that `pay` would apply for `sessionKey` given this attestation, at the current block.
    function effectiveTier(RiskAttestation calldata attestation, bytes calldata signature, address sessionKey)
        external
        view
        returns (uint8 tier)
    {
        (tier,) = _resolveTier(attestation, signature, sessionKey, _sessions[sessionKey].generation);
    }

    function hashAttestation(RiskAttestation calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    RISK_ATTESTATION_TYPEHASH,
                    a.session,
                    a.tier,
                    a.issuedAt,
                    a.validUntil,
                    a.dataWatermark,
                    a.sessionNonce,
                    a.attestorEpoch
                )
            )
        );
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ============================================================= internal
    /// @dev Any failure (no attestor, empty/forged/malformed signature, wrong session, stale generation, expired,
    ///      tier 0 or above the Owner's maxTier) silently falls back to tier 0. Never reverts.
    function _resolveTier(RiskAttestation calldata a, bytes calldata signature, address key, uint64 generation)
        private
        view
        returns (uint8, bytes32)
    {
        address att = attestor;
        if (att == address(0) || signature.length == 0) return (0, bytes32(0));
        if (a.session != key || a.sessionNonce != generation || generation == 0) return (0, bytes32(0));
        if (a.attestorEpoch != attestorEpoch) return (0, bytes32(0));
        // Lifetime: issuedAt <= now <= validUntil and validUntil - issuedAt <= MAX_ATTESTATION_TTL.
        if (a.issuedAt > block.timestamp || a.validUntil < block.timestamp) return (0, bytes32(0));
        if (a.validUntil < a.issuedAt || a.validUntil - a.issuedAt > MAX_ATTESTATION_TTL) return (0, bytes32(0));
        if (a.tier == 0 || a.tier > maxTier) return (0, bytes32(0));
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hashAttestation(a), signature);
        if (err != ECDSA.RecoverError.NoError || recovered != att) return (0, bytes32(0));
        return (a.tier, a.dataWatermark);
    }

    /// @return newAcc accumulator value (UD60x18) after adding `amount`, if within the tier cap.
    function _checkVelocity(uint256 amount, uint8 tier) private view returns (uint256 newAcc) {
        if (halfLife == 0) revert VelocityNotConfigured();
        uint256 cap = tier == 0 ? baseVelocityCap : tierVelocityCap[tier];
        // Bound before converting so huge amounts cannot overflow UD60x18.
        if (amount > cap) revert VelocityCapExceeded();
        UD60x18 next = _decayedAccumulator() + convert(amount);
        if (next > convert(cap)) revert VelocityCapExceeded();
        newAcc = UD60x18.unwrap(next);
    }

    /// @dev acc * 2^(-dt/halfLife). Rounds down (decay never under-applies by more than 1e-18 raw unit).
    function _decayedAccumulator() private view returns (UD60x18) {
        UD60x18 acc = ud(_accumulator);
        uint256 h = halfLife;
        if (h == 0 || UD60x18.unwrap(acc) == 0) return acc;
        uint256 dt = block.timestamp - _accLastUpdate;
        if (dt == 0) return acc;
        // ud(dt).div(ud(h)) == dt/h in UD60x18; dt is bounded by realistic timestamps (< 2^48) so no overflow.
        UD60x18 exponent = ud(dt).div(ud(h));
        if (UD60x18.unwrap(exponent) > uEXP2_MAX_INPUT) return ud(0); // 2^-192 * acc == 0 for any acc we can store
        return acc.div(exp2(exponent));
    }

    /// @dev `from` must decrease by exactly `amount` and `to` must increase by exactly `amount`.
    function _requireExactDelta(
        uint256 fromBefore,
        uint256 fromAfter,
        uint256 toBefore,
        uint256 toAfter,
        uint256 amount
    ) private pure {
        if (fromAfter > fromBefore || fromBefore - fromAfter != amount) revert TokenTransferMismatch();
        if (toAfter < toBefore || toAfter - toBefore != amount) revert TokenTransferMismatch();
    }

    function _transferExact(address payee, uint256 amount) private {
        uint256 vaultBalanceBefore = token.balanceOf(address(this));
        uint256 payeeBefore = token.balanceOf(payee);
        token.safeTransfer(payee, amount);
        uint256 vaultAfter = token.balanceOf(address(this));
        uint256 payeeAfter = token.balanceOf(payee);
        // Written to avoid underflow panics: any deviation from an exact `amount` move is a custom-error revert.
        if (vaultAfter > vaultBalanceBefore || vaultBalanceBefore - vaultAfter != amount) {
            revert TokenTransferMismatch();
        }
        if (payeeAfter < payeeBefore || payeeAfter - payeeBefore != amount) revert TokenTransferMismatch();
    }
}
