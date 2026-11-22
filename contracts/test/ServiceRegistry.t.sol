// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";

contract ServiceRegistryTest is Test {
    ServiceRegistry internal reg;
    address internal provider = makeAddr("provider");
    address internal other = makeAddr("other");
    address internal payee = makeAddr("payee");
    address internal payee2 = makeAddr("payee2");
    bytes32 internal constant ID = keccak256("svc");

    function setUp() public {
        reg = new ServiceRegistry();
    }

    function _register() internal {
        vm.prank(provider);
        reg.registerService(ID, payee, 1e6);
    }

    function test_Register_StoresServiceAtVersionOne() public {
        vm.expectEmit(true, true, false, true, address(reg));
        emit IServiceRegistry.ServiceRegistered(ID, provider, payee, 1e6, 1);
        _register();
        (address p, address pe, uint256 price, uint32 v, bool active) = reg.getService(ID);
        assertEq(p, provider);
        assertEq(pe, payee);
        assertEq(price, 1e6);
        assertEq(v, 1);
        assertTrue(active);
    }

    function test_RevertWhen_RegisterZeroPayee() public {
        vm.expectRevert(IServiceRegistry.ZeroPayee.selector);
        vm.prank(provider);
        reg.registerService(ID, address(0), 1e6);
    }

    function test_RevertWhen_RegisterZeroPrice() public {
        vm.expectRevert(IServiceRegistry.InvalidPrice.selector);
        vm.prank(provider);
        reg.registerService(ID, payee, 0);
    }

    function test_RevertWhen_RegisterZeroId() public {
        vm.expectRevert(IServiceRegistry.ZeroServiceId.selector);
        vm.prank(provider);
        reg.registerService(bytes32(0), payee, 1);
    }

    function test_RevertWhen_RegisterDuplicateId() public {
        _register();
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.ServiceAlreadyRegistered.selector, ID));
        vm.prank(other); // squatting by another provider is rejected too
        reg.registerService(ID, payee, 1e6);
    }

    function test_Update_IncrementsVersion() public {
        _register();
        vm.expectEmit(true, true, false, true, address(reg));
        emit IServiceRegistry.ServiceUpdated(ID, provider, payee2, 3e6, 2);
        vm.prank(provider);
        reg.updateService(ID, payee2, 3e6);
        (, address pe, uint256 price, uint32 v,) = reg.getService(ID);
        assertEq(pe, payee2);
        assertEq(price, 3e6);
        assertEq(v, 2);
        vm.prank(provider);
        reg.updateService(ID, payee2, 3e6);
        (,,, v,) = reg.getService(ID);
        assertEq(v, 3);
    }

    function test_RevertWhen_NonProviderUpdatesOrDeactivates() public {
        _register();
        vm.startPrank(other);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.NotServiceProvider.selector, ID, other));
        reg.updateService(ID, other, 1);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.NotServiceProvider.selector, ID, other));
        reg.deactivateService(ID);
        vm.stopPrank();
    }

    function test_RevertWhen_UpdateUnknownService() public {
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.ServiceNotFound.selector, ID));
        vm.prank(provider);
        reg.updateService(ID, payee, 1);
    }

    function test_RevertWhen_UpdateWithInvalidValues() public {
        _register();
        vm.startPrank(provider);
        vm.expectRevert(IServiceRegistry.ZeroPayee.selector);
        reg.updateService(ID, address(0), 1);
        vm.expectRevert(IServiceRegistry.InvalidPrice.selector);
        reg.updateService(ID, payee, 0);
        vm.stopPrank();
    }

    function test_Deactivate_IsPermanent() public {
        _register();
        vm.expectEmit(true, true, false, true, address(reg));
        emit IServiceRegistry.ServiceDeactivated(ID, provider, 1);
        vm.prank(provider);
        reg.deactivateService(ID);
        (,,,, bool active) = reg.getService(ID);
        assertFalse(active);

        vm.startPrank(provider);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.ServiceInactive.selector, ID));
        reg.updateService(ID, payee, 1);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.ServiceInactive.selector, ID));
        reg.deactivateService(ID);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.ServiceAlreadyRegistered.selector, ID));
        reg.registerService(ID, payee, 1);
        vm.stopPrank();
    }

    function testFuzz_OnlyProviderControlsService(address caller, address newPayee, uint256 price) public {
        vm.assume(caller != provider && newPayee != address(0) && price != 0);
        _register();
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(IServiceRegistry.NotServiceProvider.selector, ID, caller));
        reg.updateService(ID, newPayee, price);
        (, address pe, uint256 p, uint32 v, bool a) = reg.getService(ID);
        assertEq(pe, payee);
        assertEq(p, 1e6);
        assertEq(v, 1);
        assertTrue(a);
    }
}
