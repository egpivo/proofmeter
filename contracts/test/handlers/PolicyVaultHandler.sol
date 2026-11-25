// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";

import {PolicyVault} from "../../src/PolicyVault.sol";
import {ServiceRegistry} from "../../src/ServiceRegistry.sol";
import {IPolicyVault} from "../../src/interfaces/IPolicyVault.sol";
import {MockUSD8} from "../mocks/Tokens.sol";

/// @notice Drives valid and invalid payment attempts from several sessions plus Owner/provider/attestor actions.
///         Keeps ghost accounting derived only from successful calls and token balances, never from vault internals.
contract PolicyVaultHandler is CommonBase, StdCheats, StdUtils {
    PolicyVault public immutable vault;
    ServiceRegistry public immutable registry;
    MockUSD8 public immutable token;
    address public immutable owner;
    address public immutable provider;
    address public immutable payee;
    uint256 public immutable attestorPk;

    address[] public keys;
    bytes32[] public services;

    // ghost state
    uint256 public ghostPaid; // sum of amounts of successful payments
    uint256 public ghostPayeeReceived;
    uint256 public ghostDeposited;
    uint256 public ghostWithdrawn;
    uint256 public successfulPays;
    uint256 public honestAttempts;
    uint256 public failedPays;
    mapping(address key => mapping(uint64 gen => uint256)) public ghostSessionPaid;
    bytes32[] public usedRequestIds;
    uint256 public duplicateAccepted; // must stay 0
    uint256 public revokedOrExpiredAccepted; // must stay 0
    uint256 public tierAboveMaxApplied; // must stay 0

    // Honest fuzzed payments. payHonest only attempts services that fit the exact affordability limit
    // min(ownerCap headroom, perTxCap, sessionCap headroom, velocity headroom, vault balance), so an affordable
    // honest payment has no legitimate reason to revert.
    uint256 public ghostHonestAffordable; // honest attempts with >= 1 eligible service (a real pay() was executed)
    uint256 public ghostHonestSkipped; // honest attempts with no eligible service (no pay() call)
    uint256 public successfulFuzzPays; // fuzzed honest payments that actually succeeded (never includes the seed)
    uint256 public unexpectedHonestReverts; // affordable honest pay() that reverted: must stay 0
    bytes4 public lastUnexpectedHonestRevert;
    bool internal _honestCtx;

    // Deterministic seed payment (executed once from the fixture's setUp, excluded from fuzzing)
    bool public seeded;
    bytes32 public seedRequestId;
    address public seedKey;
    bytes32 public seedService;
    uint256 public seedAmount;

    uint256 internal reqCounter;
    bytes4 public lastRevert;
    mapping(bytes4 => uint256) public revertCounts;

    constructor(
        PolicyVault vault_,
        ServiceRegistry registry_,
        MockUSD8 token_,
        address owner_,
        address provider_,
        address payee_,
        uint256 attestorPk_,
        address[] memory keys_,
        bytes32[] memory services_
    ) {
        vault = vault_;
        registry = registry_;
        token = token_;
        owner = owner_;
        provider = provider_;
        payee = payee_;
        attestorPk = attestorPk_;
        keys = keys_;
        services = services_;
    }

    function keyCount() external view returns (uint256) {
        return keys.length;
    }

    // ---------------------------------------------------------------- payments
    struct Attempt {
        address key;
        bytes32 svc;
        uint256 price;
        uint256 quotedPrice;
        uint32 quotedVersion;
        bytes32 reqId;
        bool isReuse;
        IPolicyVault.SessionView sv;
        IPolicyVault.RiskAttestation att;
        bytes sig;
    }

    /// @notice Honest runtime: correct quote, fresh request id, optional genuine attestation.
    function payHonest(uint256 keySeed, uint256 svcSeed, uint8 tier, bool attest) external {
        uint256 idx = _liveKeyIndex(keySeed);
        if (idx == type(uint256).max) {
            // No live session: the Owner rotates one in, as an operator would.
            idx = keySeed % keys.length;
            vm.prank(owner);
            vault.createSession(keys[idx], 20e6, 200e6, uint48(block.timestamp + 10 days), services);
        }
        honestAttempts++;

        Attempt memory t;
        t.key = keys[idx];
        t.sv = vault.getSession(t.key);
        (t.att, t.sig) = _attestation(t.key, t.sv.generation, tier, attest, 0); // genuine attestation or none
        uint8 effTier = vault.effectiveTier(t.att, t.sig, t.key);
        if (effTier > vault.maxTier()) tierAboveMaxApplied++;

        uint256 limit = affordabilityLimit(t.key, effTier);
        (bytes32[] memory eligible, uint256 n) = _eligibleServices(t.key, limit);
        if (n == 0) {
            ghostHonestSkipped++;
            return;
        }
        ghostHonestAffordable++;
        t.svc = eligible[svcSeed % n];
        uint32 version;
        (,, t.price, version,) = registry.getService(t.svc);
        t.quotedPrice = t.price;
        t.quotedVersion = version;
        t.reqId = keccak256(abi.encode("h", ++reqCounter));

        uint256 before = successfulPays;
        _honestCtx = true;
        _execute(t);
        _honestCtx = false;
        if (successfulPays == before + 1) successfulFuzzPays++;
    }

    /// @notice Largest amount the vault can currently pay for `key` at `tier`:
    ///         min(ownerCap - ownerSpent, perTxCap, sessionCap - spent, velocity headroom, vault balance).
    ///         Velocity headroom is exact: pay() requires acc + amount*1e18 <= cap*1e18, i.e.
    ///         amount <= floor((cap*1e18 - acc) / 1e18).
    function affordabilityLimit(address key, uint8 tier) public view returns (uint256 limit) {
        IPolicyVault.SessionView memory sv = vault.getSession(key);
        if (sv.revoked || block.timestamp >= sv.expiry) return 0;
        uint256 ownerCap = vault.ownerCap();
        uint256 ownerSpent = vault.ownerSpent();
        limit = ownerCap > ownerSpent ? ownerCap - ownerSpent : 0;
        limit = _min(limit, sv.perTxCap);
        limit = _min(limit, sv.sessionCap > sv.spent ? sv.sessionCap - sv.spent : 0);
        uint256 cap = tier == 0 ? vault.baseVelocityCap() : vault.tierVelocityCap(tier);
        uint256 acc = vault.currentAccumulator();
        limit = _min(limit, cap * 1e18 > acc ? (cap * 1e18 - acc) / 1e18 : 0);
        limit = _min(limit, token.balanceOf(address(vault)));
    }

    /// @dev Active, allowed for the key's current generation, and priced within `limit`.
    function _eligibleServices(address key, uint256 limit) internal view returns (bytes32[] memory out, uint256 n) {
        out = new bytes32[](services.length);
        for (uint256 i; i < services.length; ++i) {
            (address provider_,, uint256 price,, bool active) = registry.getService(services[i]);
            if (provider_ == address(0) || !active || price == 0 || price > limit) continue;
            if (!vault.isServiceAllowed(key, services[i])) continue;
            out[n++] = services[i];
        }
    }

    function eligibleServiceCount(address key, uint8 tier) external view returns (uint256 n) {
        (, n) = _eligibleServices(key, affordabilityLimit(key, tier));
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// @notice Executes one known-valid honest payment through the real PolicyVault.pay path: first session key,
    ///         cheapest registered service, tier 0, no attestation, fresh request id. Reverts unless it succeeds.
    ///         Called once from the fixture's setUp; excluded from the fuzzer's selector set. It updates the shared
    ///         ghost accounting (successfulPays, ghostPaid, ...) but NEVER successfulFuzzPays / ghostHonestAffordable.
    function seedHonestPayment() external {
        require(!seeded, "already seeded");
        uint256 cheapest;
        uint256 cheapestPrice = type(uint256).max;
        for (uint256 i; i < services.length; ++i) {
            (,, uint256 price,,) = registry.getService(services[i]);
            if (price < cheapestPrice) (cheapest, cheapestPrice) = (i, price);
        }
        uint256 before = successfulPays;
        _pay(0, cheapest, 0, false, 0, false, 0);
        require(successfulPays == before + 1, "seed payment did not succeed");
        seeded = true;
        seedRequestId = usedRequestIds[usedRequestIds.length - 1];
        seedKey = keys[0];
        seedService = services[cheapest];
        seedAmount = cheapestPrice;
    }

    function _liveKeyIndex(uint256 seed) internal view returns (uint256) {
        for (uint256 i; i < keys.length; ++i) {
            uint256 j = (seed % keys.length + i) % keys.length;
            IPolicyVault.SessionView memory sv = vault.getSession(keys[j]);
            if (!sv.revoked && block.timestamp < sv.expiry) return j;
        }
        return type(uint256).max;
    }

    /// @notice Adversarial runtime: wrong quotes, replayed ids, forged/expired/foreign/stale attestations.
    function payAdversarial(
        uint256 keySeed,
        uint256 svcSeed,
        uint256 mode,
        bool reuseRequestId,
        uint8 tier,
        bool signAttestation,
        uint256 attSeed
    ) external {
        _pay(keySeed, svcSeed, mode, reuseRequestId, tier, signAttestation, attSeed);
    }

    function _pay(
        uint256 keySeed,
        uint256 svcSeed,
        uint256 mode,
        bool reuseRequestId,
        uint8 tier,
        bool signAttestation,
        uint256 attSeed
    ) internal {
        Attempt memory t;
        t.key = keys[keySeed % keys.length];
        t.svc = services[svcSeed % services.length];
        uint32 version;
        (,, t.price, version,) = registry.getService(t.svc);

        // Mostly correct quotes, sometimes deliberately wrong.
        uint256 m = mode % 10;
        t.quotedPrice = m == 8 ? t.price + 1 : t.price;
        t.quotedVersion = m == 9 ? version + 1 : version;

        t.isReuse = reuseRequestId && usedRequestIds.length > 0;
        t.reqId = t.isReuse ? usedRequestIds[attSeed % usedRequestIds.length] : keccak256(abi.encode("h", ++reqCounter));

        t.sv = vault.getSession(t.key);
        (t.att, t.sig) = _attestation(t.key, t.sv.generation, tier, signAttestation, attSeed);
        if (vault.effectiveTier(t.att, t.sig, t.key) > vault.maxTier()) tierAboveMaxApplied++;
        _execute(t);
    }

    function _execute(Attempt memory t) internal {
        uint256 payeeBefore = token.balanceOf(payee);
        vm.prank(t.key);
        try vault.pay(t.svc, t.reqId, t.quotedPrice, t.quotedVersion, t.att, t.sig) {
            successfulPays++;
            ghostPaid += t.price;
            ghostPayeeReceived += token.balanceOf(payee) - payeeBefore;
            ghostSessionPaid[t.key][t.sv.generation] += t.price;
            if (t.isReuse) duplicateAccepted++;
            if (t.sv.revoked || block.timestamp >= t.sv.expiry) revokedOrExpiredAccepted++;
            usedRequestIds.push(t.reqId);
        } catch (bytes memory reason) {
            failedPays++;
            bytes4 sel = bytes4(reason);
            lastRevert = sel;
            revertCounts[sel]++;
            if (_honestCtx) {
                unexpectedHonestReverts++;
                lastUnexpectedHonestRevert = sel;
            }
        }
    }

    function _attestation(address key, uint64 gen, uint8 tier, bool doSign, uint256 seed)
        internal
        view
        returns (IPolicyVault.RiskAttestation memory a, bytes memory sig)
    {
        if (!doSign) return (a, sig);
        uint256 variant = seed % 5;
        a = IPolicyVault.RiskAttestation({
            session: variant == 1 ? keys[(seed / 5) % keys.length] : key,
            tier: tier % 4,
            issuedAt: uint48(variant == 2 ? block.timestamp - 2 hours : block.timestamp),
            validUntil: uint48(variant == 2 ? block.timestamp - 1 : block.timestamp + 1 hours),
            dataWatermark: keccak256("ds"),
            sessionNonce: variant == 3 ? gen + 1 : gen,
            attestorEpoch: vault.attestorEpoch()
        });
        uint256 pk = variant == 4 ? attestorPk + 1 : attestorPk;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, vault.hashAttestation(a));
        sig = abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------ Owner actions
    function revoke(uint256 keySeed) external {
        address key = keys[keySeed % keys.length];
        vm.prank(owner);
        try vault.revokeSession(key) {} catch {}
    }

    function recreate(uint256 keySeed, uint256 perTx, uint256 cap, uint32 ttl) external {
        address key = keys[keySeed % keys.length];
        // Whole-token bounds: the fuzzer's small-value bias would otherwise create sessions unable to pay anything.
        perTx = bound(perTx, 5, 20) * 1e6;
        cap = bound(cap, perTx / 1e6, 200) * 1e6;
        ttl = uint32(bound(ttl, 1, 30 days));
        vm.prank(owner);
        try vault.createSession(key, perTx, cap, uint48(block.timestamp + ttl), services) {} catch {}
    }

    function setOwnerCap(uint256 headroom) external {
        // Valid range only (lowering below spent is covered by unit tests); keeps payments reachable.
        uint256 cap = vault.ownerSpent() + bound(headroom, 0, 300) * 1e6;
        vm.prank(owner);
        try vault.setOwnerCap(cap) {} catch {}
    }

    function setMaxTier(uint8 t) external {
        vm.prank(owner);
        vault.setMaxTier(t % 4);
    }

    function deposit(uint256 amount) external {
        amount = bound(amount, 1, 100e6);
        token.mint(owner, amount);
        vm.startPrank(owner);
        token.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
        ghostDeposited += amount;
    }

    function withdraw(uint256 amount) external {
        amount = bound(amount, 1, 100e6);
        vm.prank(owner);
        try vault.withdraw(amount) {
            ghostWithdrawn += amount;
        } catch {}
    }

    // --------------------------------------------------------- provider actions
    function updatePrice(uint256 svcSeed, uint256 price) external {
        bytes32 svc = services[svcSeed % services.length];
        price = bound(price, 1, 10) * 1e6 - (price % 1e6); // in [1, 10e6], includes sub-token prices
        vm.prank(provider);
        try registry.updateService(svc, payee, price) {} catch {}
    }

    // ------------------------------------------------------------------- time
    function warp(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 6 hours));
    }
}
