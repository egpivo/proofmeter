// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {PolicyVault} from "../src/PolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";
import {DeployPreflight} from "./DeployPreflight.sol";

/// @notice Deploys ServiceRegistry (unless REGISTRY_ADDRESS is set) and a PolicyVault owned by the broadcaster.
///         Chain ID (44005) and token (tUSD8) are hard-coded in DeployPreflight; env vars cannot override them.
/// Usage: forge script script/Deploy.s.sol --rpc-url aevum --broadcast --private-key $OWNER_PRIVATE_KEY
contract Deploy is Script {
    function run() external returns (ServiceRegistry registry, PolicyVault vault) {
        address existing = vm.envOr("REGISTRY_ADDRESS", address(0));
        DeployPreflight.check(existing);

        vm.startBroadcast();
        registry = existing == address(0) ? new ServiceRegistry() : ServiceRegistry(existing);
        vault = new PolicyVault(IERC20(DeployPreflight.TUSD8), IServiceRegistry(address(registry)));
        vm.stopBroadcast();

        console2.log("ServiceRegistry", address(registry));
        console2.log("PolicyVault", address(vault));
        console2.log("Owner", vault.owner());
    }
}
