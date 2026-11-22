// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IServiceRegistry} from "./interfaces/IServiceRegistry.sol";

/// @title ServiceRegistry
/// @notice Providers register their own priced services. Every price/payee change bumps `version`, so a payer
///         that confirms (price, version) can never be charged a silently changed price.
/// @dev Deactivation is permanent: a deactivated serviceId can be neither updated nor re-registered.
contract ServiceRegistry is IServiceRegistry {
    struct Service {
        address provider; // slot 0 (20 bytes)
        uint32 version; //   slot 0 (4 bytes)
        bool active; //      slot 0 (1 byte)
        address payee; //    slot 1
        uint256 pricePerCall; // slot 2
    }

    mapping(bytes32 serviceId => Service) private _services;

    /// @inheritdoc IServiceRegistry
    function registerService(bytes32 serviceId, address payee, uint256 pricePerCall) external {
        if (serviceId == bytes32(0)) revert ZeroServiceId();
        if (payee == address(0)) revert ZeroPayee();
        if (pricePerCall == 0) revert InvalidPrice();
        if (_services[serviceId].provider != address(0)) revert ServiceAlreadyRegistered(serviceId);

        _services[serviceId] =
            Service({provider: msg.sender, version: 1, active: true, payee: payee, pricePerCall: pricePerCall});
        emit ServiceRegistered(serviceId, msg.sender, payee, pricePerCall, 1);
    }

    /// @inheritdoc IServiceRegistry
    function updateService(bytes32 serviceId, address payee, uint256 pricePerCall) external {
        Service storage s = _requireProvider(serviceId);
        if (!s.active) revert ServiceInactive(serviceId);
        if (payee == address(0)) revert ZeroPayee();
        if (pricePerCall == 0) revert InvalidPrice();

        s.payee = payee;
        s.pricePerCall = pricePerCall;
        uint32 newVersion = s.version + 1; // checked arithmetic: reverts after 2^32-1 updates
        s.version = newVersion;
        emit ServiceUpdated(serviceId, msg.sender, payee, pricePerCall, newVersion);
    }

    /// @inheritdoc IServiceRegistry
    function deactivateService(bytes32 serviceId) external {
        Service storage s = _requireProvider(serviceId);
        if (!s.active) revert ServiceInactive(serviceId);
        s.active = false;
        emit ServiceDeactivated(serviceId, msg.sender, s.version);
    }

    /// @inheritdoc IServiceRegistry
    function getService(bytes32 serviceId)
        external
        view
        returns (address provider, address payee, uint256 pricePerCall, uint32 version, bool active)
    {
        Service storage s = _services[serviceId];
        return (s.provider, s.payee, s.pricePerCall, s.version, s.active);
    }

    function _requireProvider(bytes32 serviceId) private view returns (Service storage s) {
        s = _services[serviceId];
        if (s.provider == address(0)) revert ServiceNotFound(serviceId);
        if (s.provider != msg.sender) revert NotServiceProvider(serviceId, msg.sender);
    }
}
