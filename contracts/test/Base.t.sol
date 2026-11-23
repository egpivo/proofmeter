// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {PolicyVault} from "../src/PolicyVault.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IPolicyVault} from "../src/interfaces/IPolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";
import {MockUSD8} from "./mocks/Tokens.sol";

/// @notice Shared fixture: one Owner vault, two runtimes ("claude" and "codex") with independent session keys.
abstract contract BaseTest is Test {
    uint256 internal constant ONE = 1e6; // 1 tUSD8 in raw units (6 decimals)

    bytes32 internal constant SVC_A = keccak256("svc.weather");
    bytes32 internal constant SVC_B = keccak256("svc.search");
    bytes32 internal constant SVC_C = keccak256("svc.not-allowed");

    uint256 internal constant PRICE_A = 1 * ONE;
    uint256 internal constant PRICE_B = 2 * ONE;

    uint256 internal constant OWNER_CAP = 1_000 * ONE;
    uint256 internal constant DEPOSIT = 1_000 * ONE;
    uint256 internal constant BASE_VELOCITY = 50 * ONE;
    uint256 internal constant HALF_LIFE = 1 hours;
    uint256 internal constant TIER1_VELOCITY = 100 * ONE;
    uint256 internal constant TIER2_VELOCITY = 500 * ONE;
    uint256 internal constant PER_TX = 10 * ONE;
    uint256 internal constant SESSION_CAP = 400 * ONE;

    address internal owner = makeAddr("owner");
    address internal provider = makeAddr("provider");
    address internal payee = makeAddr("payee");
    address internal claude = makeAddr("claude");
    address internal codex = makeAddr("codex");
    address internal stranger = makeAddr("stranger");

    uint256 internal attestorPk = 0xA77E57;
    address internal attestor;

    MockUSD8 internal token;
    ServiceRegistry internal registry;
    PolicyVault internal vault;

    uint256 internal reqNonce;

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        attestor = vm.addr(attestorPk);
        token = new MockUSD8();
        _deployVault(IERC20(address(token)));
    }

    function _deployVault(IERC20 t) internal {
        _deployVault(t, true);
    }

    /// @param viaDeposit false funds the vault by minting to it directly (for tokens whose deposit() must revert).
    function _deployVault(IERC20 t, bool viaDeposit) internal {
        registry = new ServiceRegistry();
        vm.startPrank(provider);
        registry.registerService(SVC_A, payee, PRICE_A);
        registry.registerService(SVC_B, payee, PRICE_B);
        registry.registerService(SVC_C, payee, PRICE_A);
        vm.stopPrank();

        vm.startPrank(owner);
        vault = new PolicyVault(t, IServiceRegistry(address(registry)));
        MockUSD8(address(t)).mint(owner, DEPOSIT * 10);
        t.approve(address(vault), type(uint256).max);
        if (viaDeposit) vault.deposit(DEPOSIT);
        else MockUSD8(address(t)).mint(address(vault), DEPOSIT);
        vault.setOwnerCap(OWNER_CAP);
        vault.setVelocity(BASE_VELOCITY, HALF_LIFE);
        vault.setTierVelocityCap(1, TIER1_VELOCITY);
        vault.setTierVelocityCap(2, TIER2_VELOCITY);
        vault.setMaxTier(1);
        vault.setAttestor(attestor);
        vault.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 7 days), _allow());
        vault.createSession(codex, PER_TX, SESSION_CAP, uint48(block.timestamp + 7 days), _allow());
        vm.stopPrank();
    }

    function _allow() internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](2);
        ids[0] = SVC_A;
        ids[1] = SVC_B;
    }

    function _noAtt() internal pure returns (IPolicyVault.RiskAttestation memory a) {}

    function _nextReq() internal returns (bytes32) {
        return keccak256(abi.encode("req", ++reqNonce));
    }

    function _pay(address key, bytes32 svc, uint256 price) internal returns (bytes32 reqId) {
        reqId = _nextReq();
        vm.prank(key);
        vault.pay(svc, reqId, price, 1, _noAtt(), "");
    }

    function _payWithAtt(
        address key,
        bytes32 svc,
        uint256 price,
        IPolicyVault.RiskAttestation memory a,
        bytes memory sig
    ) internal returns (bytes32 reqId) {
        reqId = _nextReq();
        vm.prank(key);
        vault.pay(svc, reqId, price, 1, a, sig);
    }

    /// @dev issuedAt = now (or 10 min before validUntil if already expired); epoch = vault's current epoch.
    function _att(address session, uint8 tier, uint48 validUntil, uint64 nonce)
        internal
        view
        returns (IPolicyVault.RiskAttestation memory a)
    {
        uint48 issuedAt = validUntil >= block.timestamp
            ? uint48(block.timestamp)
            : (validUntil > 10 minutes ? validUntil - 10 minutes : 0);
        a = IPolicyVault.RiskAttestation({
            session: session,
            tier: tier,
            issuedAt: issuedAt,
            validUntil: validUntil,
            dataWatermark: keccak256("dataset-v1"),
            sessionNonce: nonce,
            attestorEpoch: vault.attestorEpoch()
        });
    }

    function _sign(IPolicyVault.RiskAttestation memory a, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, vault.hashAttestation(a));
        return abi.encodePacked(r, s, v);
    }

    /// @dev Pay `n` calls of SVC_B (2 tUSD8 each) from `key` in the same block.
    function _burst(address key, uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _pay(key, SVC_B, PRICE_B);
        }
    }
}
