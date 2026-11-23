// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Standard 6-decimal token mirroring tUSD8's decimals.
contract MockUSD8 is ERC20 {
    constructor() ERC20("Mock tUSD8", "tUSD8") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Burns 1% on every transfer: vault debit != payee credit.
contract FeeOnTransferToken is MockUSD8 {
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @notice transfer() returns false without moving funds (SafeERC20 must catch it).
contract ReturnFalseToken is MockUSD8 {
    bool public failTransfers;

    function setFail(bool f) external {
        failTransfers = f;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (failTransfers) return false;
        return super.transfer(to, value);
    }
}

/// @notice transfer() reverts outright.
contract RevertingToken is MockUSD8 {
    bool public failTransfers;

    function setFail(bool f) external {
        failTransfers = f;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        require(!failTransfers, "transfer disabled");
        return super.transfer(to, value);
    }
}

interface IPayLike {
    struct RiskAttestation {
        address session;
        uint8 tier;
        uint48 issuedAt;
        uint48 validUntil;
        bytes32 dataWatermark;
        uint64 sessionNonce;
        uint64 attestorEpoch;
    }

    function pay(bytes32, bytes32, uint256, uint32, RiskAttestation calldata, bytes calldata) external;
    function withdraw(uint256) external;
}

/// @notice On transfer to a hook target, re-enters the vault. Used to prove nonReentrant blocks it.
contract ReentrantToken is MockUSD8 {
    address public vault;
    bytes public reentryCall;
    bool public reentryAttempted;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    function arm(address vault_, bytes calldata call_) external {
        vault = vault_;
        reentryCall = call_;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        bool ok = super.transfer(to, value);
        if (msg.sender == vault && reentryCall.length != 0 && !reentryAttempted) {
            reentryAttempted = true;
            (reentrySucceeded, reentryRevertData) = vault.call(reentryCall);
        }
        return ok;
    }
}
