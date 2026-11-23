// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @notice Fixed competition deployment requirements. Deliberately NOT configurable through environment variables.
library DeployPreflight {
    uint256 internal constant AEVUM_CHAIN_ID = 44005;
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    uint8 internal constant TUSD8_DECIMALS = 6;

    error WrongChainId(uint256 actual);
    error TokenHasNoCode(address token);
    error TokenDecimalsUnreadable(address token);
    error WrongTokenDecimals(uint8 actual);
    error RegistryHasNoCode(address registry);

    /// @param registry existing ServiceRegistry to reuse, or address(0) to deploy a new one.
    function check(address registry) internal view {
        if (block.chainid != AEVUM_CHAIN_ID) revert WrongChainId(block.chainid);
        if (TUSD8.code.length == 0) revert TokenHasNoCode(TUSD8);
        try IERC20Metadata(TUSD8).decimals() returns (uint8 d) {
            if (d != TUSD8_DECIMALS) revert WrongTokenDecimals(d);
        } catch {
            revert TokenDecimalsUnreadable(TUSD8);
        }
        if (registry != address(0) && registry.code.length == 0) revert RegistryHasNoCode(registry);
    }
}
