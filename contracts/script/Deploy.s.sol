// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {PolicyVault} from "../src/PolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";

/// @notice Deploys ServiceRegistry (unless REGISTRY_ADDRESS is set) and a PolicyVault owned by the broadcaster.
/// Usage: forge script script/Deploy.s.sol --rpc-url aevum --broadcast --private-key $OWNER_PRIVATE_KEY
contract Deploy is Script {
    function run() external returns (ServiceRegistry registry, PolicyVault vault) {
        address tokenAddr = vm.envAddress("TUSD8_ADDRESS");
        address existing = vm.envOr("REGISTRY_ADDRESS", address(0));
        require(block.chainid == vm.envOr("EXPECTED_CHAIN_ID", uint256(44005)), "unexpected chain id");

        vm.startBroadcast();
        registry = existing == address(0) ? new ServiceRegistry() : ServiceRegistry(existing);
        vault = new PolicyVault(IERC20(tokenAddr), IServiceRegistry(address(registry)));
        vm.stopBroadcast();

        console2.log("ServiceRegistry", address(registry));
        console2.log("PolicyVault", address(vault));
        console2.log("Owner", vault.owner());
    }
}
