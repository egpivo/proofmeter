// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title IServiceRegistry
/// @notice Provider-controlled registry of paid services. Prices are raw ERC-20 units (tUSD8 has 6 decimals).
interface IServiceRegistry {
    // ----------------------------------------------------------------- errors
    error ZeroServiceId();
    error ZeroPayee();
    error InvalidPrice();
    error ServiceAlreadyRegistered(bytes32 serviceId);
    error ServiceNotFound(bytes32 serviceId);
    error NotServiceProvider(bytes32 serviceId, address caller);
    error ServiceInactive(bytes32 serviceId);

    // ----------------------------------------------------------------- events
    event ServiceRegistered(
        bytes32 indexed serviceId, address indexed provider, address payee, uint256 pricePerCall, uint32 version
    );
    event ServiceUpdated(
        bytes32 indexed serviceId, address indexed provider, address payee, uint256 pricePerCall, uint32 version
    );
    event ServiceDeactivated(bytes32 indexed serviceId, address indexed provider, uint32 version);

    // -------------------------------------------------------------- functions
    function registerService(bytes32 serviceId, address payee, uint256 pricePerCall) external;

    function updateService(bytes32 serviceId, address payee, uint256 pricePerCall) external;

    function deactivateService(bytes32 serviceId) external;

    function getService(bytes32 serviceId)
        external
        view
        returns (address provider, address payee, uint256 pricePerCall, uint32 version, bool active);
}
