// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {PolicyVault} from "../src/PolicyVault.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IPolicyVault} from "../src/interfaces/IPolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";
import {MockUSD8} from "./mocks/Tokens.sol";
import {DecayVectors, DecayVector} from "./DecayVectors.sol";

/// @notice Compares PolicyVault.currentAccumulator() (PRBMath exp2) against an independent mpmath reference
///         (script/decay_reference.py). Exercised through the real external path: one payment of `amount` sets the
///         accumulator to exactly amount*1e18, then time advances by `dt`.
contract DecayDifferentialTest is Test {
    /// Relative tolerance: |onchain - reference| <= reference * REL_TOL / 1e18 + ABS_TOL.
    uint256 internal constant REL_TOL = 10; // 1e-17 (observed max: 1e-18)
    uint256 internal constant ABS_TOL = 1; // 1 unit of UD60x18 (1e-18 raw token unit)

    address internal owner = makeAddr("owner");
    address internal provider = makeAddr("provider");
    address internal payee = makeAddr("payee");
    address internal session = makeAddr("session");
    bytes32 internal constant SVC = keccak256("svc");

    function _accumulatorAfter(uint256 amount, uint256 halfLife, uint256 dt) internal returns (uint256) {
        vm.warp(1_700_000_000);
        MockUSD8 token = new MockUSD8();
        ServiceRegistry registry = new ServiceRegistry();
        vm.prank(provider);
        registry.registerService(SVC, payee, amount);

        bytes32[] memory ids = new bytes32[](1);
        ids[0] = SVC;
        vm.startPrank(owner);
        PolicyVault vault = new PolicyVault(IERC20(address(token)), IServiceRegistry(address(registry)));
        token.mint(address(vault), amount);
        vault.setOwnerCap(amount);
        vault.setVelocity(vault.MAX_VELOCITY_CAP(), halfLife);
        vault.createSession(session, amount, amount, uint48(block.timestamp + 400 days), ids);
        vm.stopPrank();

        IPolicyVault.RiskAttestation memory none;
        vm.prank(session);
        vault.pay(SVC, keccak256("r"), amount, 1, none, "");
        assertEq(vault.currentAccumulator(), amount * 1e18, "payment sets accumulator exactly");

        vm.warp(block.timestamp + dt);
        return vault.currentAccumulator();
    }

    function test_DecayMatchesHighPrecisionReference() public {
        uint256 maxRelErr; // scaled 1e18
        uint256 maxAbsErr;
        uint256 above;
        uint256 below;
        for (uint256 i; i < DecayVectors.COUNT; ++i) {
            DecayVector memory v = DecayVectors.get(i);
            uint256 onchain = _accumulatorAfter(v.amount, v.halfLife, v.dt);
            uint256 diff = onchain > v.expected ? onchain - v.expected : v.expected - onchain;
            if (onchain > v.expected) above++;
            if (onchain < v.expected) below++;
            if (diff > maxAbsErr) maxAbsErr = diff;
            if (v.expected != 0) {
                uint256 rel = diff * 1e18 / v.expected;
                if (rel > maxRelErr) maxRelErr = rel;
            }
            assertLe(diff, v.expected * REL_TOL / 1e18 + ABS_TOL, v.label);
            // Conservative direction: the on-chain accumulator never under-reports recent spending.
            assertGe(onchain + ABS_TOL, v.expected, string.concat("under-reports: ", v.label));
            if (v.dt == 0) assertEq(onchain, v.expected, "zero elapsed is exact");
        }
        console2.log("vectors", DecayVectors.COUNT);
        console2.log("max relative error (1e18 = 100%)", maxRelErr);
        console2.log("max absolute error (UD60x18 units)", maxAbsErr);
        console2.log("on-chain above reference", above);
        console2.log("on-chain below reference", below);
    }

    function test_DecayExactlyHalvesAtOneHalfLife() public {
        // exp2(1) is exact in PRBMath, so one half-life is an exact halving
        assertEq(_accumulatorAfter(1e6, 1 hours, 1 hours), 5e5 * 1e18);
        assertEq(_accumulatorAfter(1e36, 1 hours, 2 hours), 25e34 * 1e18);
    }

    function test_DecayFullyDrainsAtExp2Bound() public {
        assertEq(_accumulatorAfter(1e36, 1 hours, 192 hours), 0);
        assertEq(_accumulatorAfter(1e36, 1 hours, 365 days), 0);
    }
}
