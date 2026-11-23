// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {PolicyVault} from "../src/PolicyVault.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IPolicyVault} from "../src/interfaces/IPolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";
import {MockUSD8} from "./mocks/Tokens.sol";
import {PolicyVaultHandler} from "./handlers/PolicyVaultHandler.sol";

/// @notice Shared fixture for the invariant campaign and for the harness self-tests. Holds setUp and the bodies of
///         the five safety properties, so unit tests can call exactly what the invariants call.
abstract contract PolicyVaultInvariantFixture is StdInvariant, Test {
    PolicyVault internal vault;
    ServiceRegistry internal registry;
    MockUSD8 internal token;
    PolicyVaultHandler internal handler;

    address internal owner = makeAddr("owner");
    address internal provider = makeAddr("provider");
    address internal payee = makeAddr("payee");
    uint256 internal constant ATTESTOR_PK = 0xA77E57;
    uint256 internal constant INITIAL_DEPOSIT = 500e6;

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        token = new MockUSD8();
        registry = new ServiceRegistry();

        bytes32[] memory services = new bytes32[](3);
        services[0] = keccak256("s0");
        services[1] = keccak256("s1");
        services[2] = keccak256("s2");
        vm.startPrank(provider);
        registry.registerService(services[0], payee, 1e6);
        registry.registerService(services[1], payee, 3e6);
        registry.registerService(services[2], payee, 7e6);
        vm.stopPrank();

        address[] memory keys = new address[](3);
        keys[0] = makeAddr("claude");
        keys[1] = makeAddr("codex");
        keys[2] = makeAddr("third");

        vm.startPrank(owner);
        vault = new PolicyVault(IERC20(address(token)), IServiceRegistry(address(registry)));
        token.mint(owner, INITIAL_DEPOSIT);
        token.approve(address(vault), INITIAL_DEPOSIT);
        vault.deposit(INITIAL_DEPOSIT);
        vault.setOwnerCap(300e6);
        vault.setVelocity(40e6, 1 hours);
        vault.setTierVelocityCap(1, 80e6);
        vault.setTierVelocityCap(2, 160e6);
        vault.setTierVelocityCap(3, 1_000e6);
        vault.setMaxTier(2);
        vault.setAttestor(vm.addr(ATTESTOR_PK));
        for (uint256 i; i < keys.length; ++i) {
            vault.createSession(keys[i], 10e6, 120e6, uint48(block.timestamp + 10 days), services);
        }
        vm.stopPrank();

        handler = new PolicyVaultHandler(vault, registry, token, owner, provider, payee, ATTESTOR_PK, keys, services);

        // Deterministic non-vacuity: every campaign starts from a state that already contains one real, successful
        // honest PolicyVault.pay (reverts here if it does not succeed). The fuzzer cannot call the seed function.
        handler.seedHonestPayment();

        targetContract(address(handler));
        bytes4[] memory excluded = new bytes4[](1);
        excluded[0] = PolicyVaultHandler.seedHonestPayment.selector;
        excludeSelector(FuzzSelector({addr: address(handler), selectors: excluded}));
    }

    // ------------------------------------------------- five safety properties
    function _checkOwnerSpentNeverExceedsOwnerCap() internal view {
        assertLe(vault.ownerSpent(), vault.ownerCap());
        // ownerSpent is exactly what left the vault through successful payments
        assertEq(vault.ownerSpent(), handler.ghostPaid());
    }

    function _checkSessionSpentNeverExceedsSessionCap() internal view {
        for (uint256 i; i < handler.keyCount(); ++i) {
            address key = handler.keys(i);
            IPolicyVault.SessionView memory sv = vault.getSession(key);
            assertLe(sv.spent, sv.sessionCap);
            assertEq(sv.spent, handler.ghostSessionPaid(key, sv.generation));
        }
    }

    function _checkTokenConservation() internal view {
        assertEq(handler.ghostPayeeReceived(), handler.ghostPaid(), "payee credit == payments");
        assertEq(
            token.balanceOf(address(vault)),
            INITIAL_DEPOSIT + handler.ghostDeposited() - handler.ghostWithdrawn() - handler.ghostPaid(),
            "vault balance reconciles"
        );
    }

    function _checkNoDuplicateOrUnauthorizedPayment() internal view {
        assertEq(handler.duplicateAccepted(), 0);
        assertEq(handler.revokedOrExpiredAccepted(), 0);
        assertEq(handler.tierAboveMaxApplied(), 0);
    }

    function _checkAccumulatorWithinHighestReachableCap() internal view {
        // The accumulator can never exceed the largest cap the Owner ever allowed (tier 3 cap)
        assertLe(vault.currentAccumulator(), 1_000e6 * 1e18);
    }

    // ------------------------------------------------------ harness integrity
    /// @dev Replaces the former "3 honest attempts => >= 1 success" guard, which was false whenever policy limits
    ///      (e.g. OwnerCap headroom 0) legitimately rejected every attempt.
    function _checkHarnessIntegrity() internal view {
        // (a) Fuzzed non-vacuity: if any honest fuzz step found an affordable service, at least one fuzzed honest
        //     payment must actually have succeeded. The setUp seed never counts toward successfulFuzzPays.
        if (handler.ghostHonestAffordable() > 0) {
            assertGt(handler.successfulFuzzPays(), 0, "affordable honest attempts but no fuzzed payment succeeded");
        }
        // (b) An affordable honest payment has no legitimate reason to revert.
        assertEq(handler.unexpectedHonestReverts(), 0, "affordable honest payment reverted");
        // (c) Seed state (optional deterministic baseline) is present and visible on-chain.
        assertTrue(handler.seeded(), "seed payment missing");
        assertTrue(vault.isRequestIdUsed(handler.seedRequestId()), "seed request id not consumed on-chain");
    }
}
