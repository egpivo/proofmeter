// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPolicyVault} from "../src/interfaces/IPolicyVault.sol";
import {PolicyVaultInvariantFixture} from "./PolicyVaultInvariantFixture.sol";
import {PolicyVaultHandler} from "./handlers/PolicyVaultHandler.sol";

/// @notice Self-tests for the invariant harness. Uses the real fixture (real PolicyVault, real token, real handler).
///         Successful payments are always real PolicyVault.pay calls; no mocked success. Contains no invariant_*.
contract PolicyVaultHarnessTest is PolicyVaultInvariantFixture {
    function _allSafetyChecks() internal view {
        _checkOwnerSpentNeverExceedsOwnerCap();
        _checkSessionSpentNeverExceedsSessionCap();
        _checkTokenConservation();
        _checkNoDuplicateOrUnauthorizedPayment();
        _checkAccumulatorWithinHighestReachableCap();
    }

    function externalHarnessCheck() external view {
        _checkHarnessIntegrity();
    }

    function externalTokenConservationCheck() external view {
        _checkTokenConservation();
    }

    // ------------------------------------------------------------- seed (setUp)

    function test_SetupSeedIsExcludedFromFuzzCounters() public view {
        assertTrue(handler.seeded());
        assertEq(handler.successfulPays(), 1, "seed is a real successful pay()");
        assertEq(handler.successfulFuzzPays(), 0, "seed never counts as a fuzzed success");
        assertEq(handler.ghostHonestAffordable(), 0);
        assertEq(handler.ghostHonestSkipped(), 0);
        assertEq(handler.honestAttempts(), 0);
        // seed is real: balances and spending moved
        assertEq(token.balanceOf(payee), 1e6);
        assertEq(vault.ownerSpent(), 1e6);
        assertTrue(vault.isRequestIdUsed(handler.seedRequestId()));
    }

    function test_SeedSelectorIsExcludedFromFuzzing() public view {
        FuzzSelector[] memory ex = excludeSelectors();
        assertEq(ex.length, 1);
        assertEq(ex[0].addr, address(handler));
        assertEq(ex[0].selectors.length, 1);
        assertEq(ex[0].selectors[0], PolicyVaultHandler.seedHonestPayment.selector);
    }

    function test_RevertWhen_SeedCalledTwice() public {
        vm.expectRevert(bytes("already seeded"));
        handler.seedHonestPayment();
    }

    // ------------------------------------------------- affordable honest payment

    function test_AffordableHonestPaymentSucceeds() public {
        assertGt(handler.eligibleServiceCount(handler.keys(1), 0), 0);
        handler.payHonest(1, 0, 0, false);
        assertEq(handler.ghostHonestAffordable(), 1);
        assertEq(handler.successfulFuzzPays(), 1);
        assertEq(handler.ghostHonestSkipped(), 0);
        assertEq(handler.unexpectedHonestReverts(), 0);
        _checkHarnessIntegrity();
    }

    function test_FuzzedSuccessUpdatesBalancesAndGhostAccounting() public {
        address key = handler.keys(2);
        uint256 payeeBefore = token.balanceOf(payee);
        uint256 vaultBefore = token.balanceOf(address(vault));
        uint256 spentBefore = vault.ownerSpent();
        handler.payHonest(2, 7, 0, false);
        uint256 paid = vault.ownerSpent() - spentBefore;
        assertGt(paid, 0);
        assertEq(token.balanceOf(payee) - payeeBefore, paid, "payee credited");
        assertEq(vaultBefore - token.balanceOf(address(vault)), paid, "vault debited");
        assertEq(handler.ghostPaid(), vault.ownerSpent());
        assertEq(handler.ghostPayeeReceived(), token.balanceOf(payee));
        assertEq(handler.ghostSessionPaid(key, vault.getSession(key).generation), vault.getSession(key).spent);
        assertEq(handler.usedRequestIds(handler.successfulPays() - 1) != bytes32(0), true);
        _allSafetyChecks();
    }

    // ------------------------------------------------------- legitimate skipping

    function test_NoAffordableServiceSkipsInsteadOfFailing() public {
        // Every key recreated with the minimum per-tx cap the handler allows (5 tUSD8); every price raised above it
        for (uint256 i; i < 3; ++i) {
            handler.revoke(i);
            handler.recreate(i, 0, 0, 1 days);
            assertEq(vault.getSession(handler.keys(i)).perTxCap, 5e6);
        }
        for (uint256 s; s < 3; ++s) {
            handler.updatePrice(s, 10); // 10e6 - 10 > 5e6
        }
        uint256 spent = vault.ownerSpent();
        for (uint256 i; i < 4; ++i) {
            handler.payHonest(i, i, 0, false);
        }
        assertEq(handler.ghostHonestSkipped(), 4);
        assertEq(handler.ghostHonestAffordable(), 0);
        assertEq(handler.successfulFuzzPays(), 0);
        assertEq(vault.ownerSpent(), spent);
        _allSafetyChecks();
        _checkHarnessIntegrity(); // no affordable attempts => guard does not demand a success
    }

    /// Exact seed-9 counterexample from Phase 1.1: OwnerCap headroom 0, then honest attempts.
    function test_OwnerCapExhaustionCausesLegitimateSkipping() public {
        handler.setOwnerCap(0);
        assertEq(vault.ownerCap(), vault.ownerSpent());
        for (uint256 i; i < 5; ++i) {
            assertEq(handler.affordabilityLimit(handler.keys(i % 3), 0), 0);
            handler.payHonest(i, i, uint8(i), i % 2 == 0);
        }
        assertEq(handler.ghostHonestSkipped(), 5);
        assertEq(handler.ghostHonestAffordable(), 0);
        assertEq(handler.failedPays(), 0, "no pay() was even attempted");
        _allSafetyChecks();
        _checkHarnessIntegrity(); // previously failed: "no successful payments in run"
    }

    function test_VelocityExhaustionCausesLegitimateSkipping() public {
        // Same block, tier 0 (base velocity cap 40 tUSD8): spend until velocity headroom < cheapest price (1 tUSD8)
        for (uint256 i; i < 60; ++i) {
            handler.payHonest(i, i, 0, false);
        }
        assertGt(handler.successfulFuzzPays(), 0);
        assertGt(handler.ghostHonestSkipped(), 0, "later attempts skipped");
        assertEq(handler.unexpectedHonestReverts(), 0);
        // The binding constraint is velocity, not owner/session caps or balance
        uint256 velocityHeadroom = (vault.baseVelocityCap() * 1e18 - vault.currentAccumulator()) / 1e18;
        assertLt(velocityHeadroom, 1e6, "velocity exhausted");
        assertGt(vault.ownerCap() - vault.ownerSpent(), 100e6, "owner cap not binding");
        assertGt(token.balanceOf(address(vault)), 100e6, "balance not binding");
        // A direct over-limit payment confirms the vault itself would reject it
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = keccak256("s0");
        IPolicyVault.RiskAttestation memory none;
        vm.prank(handler.keys(0));
        vm.expectRevert(IPolicyVault.VelocityCapExceeded.selector);
        vault.pay(keccak256("s0"), keccak256("direct"), 1e6, 1, none, "");
        // After decay, the honest payer can pay again
        handler.warp(2 hours);
        uint256 before = handler.successfulFuzzPays();
        handler.payHonest(0, 0, 0, false);
        assertEq(handler.successfulFuzzPays(), before + 1);
        _allSafetyChecks();
        _checkHarnessIntegrity();
    }

    function test_CampaignWithNoFurtherSuccessesDoesNotFalselyFail() public {
        handler.setOwnerCap(0);
        handler.updatePrice(1, 10);
        handler.revoke(1);
        handler.warp(3 hours);
        for (uint256 i; i < 6; ++i) {
            handler.payHonest(i, i, 3, true);
            handler.payAdversarial(i, i, i, i % 2 == 0, uint8(i), true, i);
        }
        assertEq(handler.successfulFuzzPays(), 0);
        assertEq(handler.ghostHonestAffordable(), 0);
        assertGt(handler.ghostHonestSkipped(), 0);
        assertGt(handler.failedPays(), 0, "adversarial attempts still exercised and rejected");
        _allSafetyChecks();
        _checkHarnessIntegrity();
    }

    // -------------------------------------------------------- guard still bites

    /// If an affordable honest pay() reverts, the harness must flag it. We force a non-policy failure in the token
    /// transfer (vm.mockCallRevert affects failure only; no success is mocked).
    function test_AffordableHonestRevertIsFlagged() public {
        vm.mockCallRevert(address(token), abi.encodeWithSelector(IERC20.transfer.selector), bytes("boom"));
        handler.payHonest(1, 0, 0, false);
        vm.clearMockedCalls();
        assertEq(handler.ghostHonestAffordable(), 1);
        assertEq(handler.successfulFuzzPays(), 0);
        assertEq(handler.unexpectedHonestReverts(), 1);
        vm.expectRevert();
        this.externalHarnessCheck();
    }

    function test_SafetyChecksStillDetectAccountingDrift() public {
        token.mint(address(vault), 1); // out-of-band balance change
        vm.expectRevert();
        this.externalTokenConservationCheck();
    }
}
