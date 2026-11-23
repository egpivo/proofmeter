// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PolicyVaultInvariantFixture} from "./PolicyVaultInvariantFixture.sol";

/// @notice Five safety invariants over a randomized campaign of honest/adversarial payments and Owner/provider
///         actions. Bodies live in the fixture so PolicyVaultHarnessTest can exercise exactly the same checks.
contract PolicyVaultInvariantTest is PolicyVaultInvariantFixture {
    /// #1
    function invariant_ownerSpentNeverExceedsOwnerCap() public view {
        _checkOwnerSpentNeverExceedsOwnerCap();
    }

    /// #2
    function invariant_sessionSpentNeverExceedsSessionCap() public view {
        _checkSessionSpentNeverExceedsSessionCap();
    }

    function invariant_tokenConservation() public view {
        _checkTokenConservation();
    }

    function invariant_noDuplicateOrUnauthorizedPayment() public view {
        _checkNoDuplicateOrUnauthorizedPayment();
    }

    function invariant_accumulatorWithinHighestReachableCap() public view {
        _checkAccumulatorWithinHighestReachableCap();
    }

    function afterInvariant() external view {
        _checkHarnessIntegrity();
    }
}
