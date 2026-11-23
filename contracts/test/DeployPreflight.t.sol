// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployPreflight} from "../script/DeployPreflight.sol";
import {MockUSD8} from "./mocks/Tokens.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";

contract EighteenDecimals {
    function decimals() external pure returns (uint8) {
        return 18;
    }
}

contract NoDecimals {}

contract PreflightHarness {
    function check(address registry) external view {
        DeployPreflight.check(registry);
    }
}

contract DeployPreflightTest is Test {
    PreflightHarness internal h;
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function setUp() public {
        h = new PreflightHarness();
        vm.chainId(44005);
        vm.etch(TUSD8, address(new MockUSD8()).code);
    }

    function test_ConstantsAreFixed() public pure {
        assertEq(DeployPreflight.AEVUM_CHAIN_ID, 44005);
        assertEq(DeployPreflight.TUSD8, TUSD8);
        assertEq(DeployPreflight.TUSD8_DECIMALS, 6);
    }

    function test_PassesOnAevumWithNewRegistry() public view {
        h.check(address(0));
    }

    function test_PassesWithExistingRegistry() public {
        h.check(address(new ServiceRegistry()));
    }

    function test_RevertWhen_WrongChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.WrongChainId.selector, 1));
        h.check(address(0));
    }

    function testFuzz_RevertWhen_AnyOtherChain(uint64 id) public {
        vm.assume(id != 44005 && id != 0);
        vm.chainId(id);
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.WrongChainId.selector, uint256(id)));
        h.check(address(0));
    }

    function test_RevertWhen_TokenHasNoCode() public {
        vm.etch(TUSD8, "");
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.TokenHasNoCode.selector, TUSD8));
        h.check(address(0));
    }

    function test_RevertWhen_TokenDecimalsWrong() public {
        vm.etch(TUSD8, address(new EighteenDecimals()).code);
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.WrongTokenDecimals.selector, 18));
        h.check(address(0));
    }

    function test_RevertWhen_TokenDecimalsUnreadable() public {
        vm.etch(TUSD8, address(new NoDecimals()).code);
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.TokenDecimalsUnreadable.selector, TUSD8));
        h.check(address(0));
    }

    function test_RevertWhen_RegistryHasNoCode() public {
        address eoa = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.RegistryHasNoCode.selector, eoa));
        h.check(eoa);
    }

    function test_EnvCannotOverrideChainOrToken() public {
        vm.setEnv("EXPECTED_CHAIN_ID", "1");
        vm.setEnv("TUSD8_ADDRESS", vm.toString(makeAddr("fake")));
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployPreflight.WrongChainId.selector, 1));
        h.check(address(0));
        vm.chainId(44005);
        h.check(address(0)); // still checks the hard-coded tUSD8, which is etched here
    }
}
