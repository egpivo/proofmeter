// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BaseTest} from "./Base.t.sol";
import {PolicyVault} from "../src/PolicyVault.sol";
import {IPolicyVault} from "../src/interfaces/IPolicyVault.sol";
import {IServiceRegistry} from "../src/interfaces/IServiceRegistry.sol";
import {
    MockUSD8,
    FeeOnTransferToken,
    ReturnFalseToken,
    RevertingToken,
    ReentrantToken,
    IPayLike
} from "./mocks/Tokens.sol";

contract PolicyVaultTest is BaseTest {
    // =====================================================================
    // Mandatory tests (#3 - #9). #1 and #2 are invariants in PolicyVaultInvariant.t.sol
    // =====================================================================

    /// #3
    function test_RevertWhen_SessionExpiredOrRevoked() public {
        _pay(claude, SVC_A, PRICE_A); // works before

        vm.prank(owner);
        vault.revokeSession(claude);
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.SessionRevoked.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");

        IPolicyVault.SessionView memory sv = vault.getSession(codex);
        vm.warp(sv.expiry); // expiry is exclusive
        vm.prank(codex);
        vm.expectRevert(IPolicyVault.SessionExpired.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");
    }

    /// #4
    function test_RevertWhen_RequestIdReused() public {
        bytes32 r = _pay(claude, SVC_A, PRICE_A);
        assertTrue(vault.isRequestIdUsed(r));
        // Same session
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.DuplicateRequestId.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");
        // Another session of the same vault: request IDs are vault-scoped
        vm.prank(codex);
        vm.expectRevert(IPolicyVault.DuplicateRequestId.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, _noAtt(), "");
        // Still rejected after the session is recreated
        vm.startPrank(owner);
        vault.revokeSession(claude);
        vault.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.DuplicateRequestId.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");
    }

    /// #5
    function test_PaymentPreservesTokenValue() public {
        uint256 vaultBefore = token.balanceOf(address(vault));
        uint256 payeeBefore = token.balanceOf(payee);
        uint256 supplyBefore = token.totalSupply();
        _pay(claude, SVC_B, PRICE_B);
        assertEq(vaultBefore - token.balanceOf(address(vault)), PRICE_B, "vault debit");
        assertEq(token.balanceOf(payee) - payeeBefore, PRICE_B, "payee credit");
        assertEq(token.totalSupply(), supplyBefore, "supply");
    }

    function testFuzz_PaymentPreservesTokenValue(uint256 price) public {
        price = bound(price, 1, PER_TX);
        vm.prank(provider);
        registry.updateService(SVC_A, payee, price); // version -> 2
        uint256 vaultBefore = token.balanceOf(address(vault));
        uint256 payeeBefore = token.balanceOf(payee);
        bytes32 r = _nextReq();
        vm.prank(claude);
        vault.pay(SVC_A, r, price, 2, _noAtt(), "");
        assertEq(vaultBefore - token.balanceOf(address(vault)), price);
        assertEq(token.balanceOf(payee) - payeeBefore, price);
        assertEq(vault.ownerSpent(), price);
        assertEq(vault.getSession(claude).spent, price);
    }

    /// #6
    function test_VelocityDecaysAndBurstReverts() public {
        // Burst: 25 x 2 tUSD8 = 50 = base cap, split between both runtimes (shared accumulator)
        _burst(claude, 13);
        _burst(codex, 12);
        assertEq(vault.currentAccumulator(), BASE_VELOCITY * 1e18);

        // 26th payment in the same block exceeds the shared tier-0 cap, from either session
        bytes32 r = _nextReq();
        vm.prank(codex);
        vm.expectRevert(IPolicyVault.VelocityCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, _noAtt(), "");
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.VelocityCapExceeded.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");

        // Decays without any transaction: one half-life halves it
        vm.warp(block.timestamp + HALF_LIFE);
        assertApproxEqRel(vault.currentAccumulator(), (BASE_VELOCITY / 2) * 1e18, 1e6); // 1e-12 relative
        vm.warp(block.timestamp + HALF_LIFE);
        assertApproxEqRel(vault.currentAccumulator(), (BASE_VELOCITY / 4) * 1e18, 1e6);
        // Monotonic decline over a partial half-life
        uint256 a0 = vault.currentAccumulator();
        vm.warp(block.timestamp + 10 minutes);
        assertLt(vault.currentAccumulator(), a0);

        // Headroom has returned: ~12.5 + 36 <= 50 succeeds, then the next one breaks the cap
        vm.warp(block.timestamp - 10 minutes);
        _burst(claude, 18); // 12.5 + 36 = 48.5
        vm.prank(codex);
        vm.expectRevert(IPolicyVault.VelocityCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, _noAtt(), "");

        // Very long idle period fully drains the accumulator (exp2 input bound path)
        vm.warp(block.timestamp + 365 days);
        assertEq(vault.currentAccumulator(), 0);
    }

    function testFuzz_AccumulatorNeverIncreasesWithoutPayment(uint32 dt1, uint32 dt2) public {
        _burst(claude, 10);
        vm.warp(block.timestamp + dt1);
        uint256 a1 = vault.currentAccumulator();
        vm.warp(block.timestamp + dt2);
        assertLe(vault.currentAccumulator(), a1);
        assertLe(a1, 20 * ONE * 1e18);
    }

    /// #7
    function test_InvalidOrExpiredAttestationFallsBackToTierZero() public {
        uint64 gen = vault.getSession(claude).generation;
        _burst(claude, 25); // accumulator at tier-0 cap (50)

        IPolicyVault.RiskAttestation memory good = _att(claude, 1, uint48(block.timestamp + 1 hours), gen);
        bytes memory goodSig = _sign(good, attestorPk);
        assertEq(vault.effectiveTier(good, goodSig, claude), 1, "sanity: valid attestation is tier 1");

        // (a) forged signer
        bytes memory forged = _sign(good, 0xBAD);
        assertEq(vault.effectiveTier(good, forged, claude), 0);
        _expectVelocityRevert(claude, good, forged);

        // (b) expired
        IPolicyVault.RiskAttestation memory expired = _att(claude, 1, uint48(block.timestamp - 1), gen);
        bytes memory expiredSig = _sign(expired, attestorPk);
        assertEq(vault.effectiveTier(expired, expiredSig, claude), 0);
        _expectVelocityRevert(claude, expired, expiredSig);

        // (c) malformed signature bytes (wrong length / garbage) do not revert, just fall back
        bytes memory garbage = hex"deadbeef";
        assertEq(vault.effectiveTier(good, garbage, claude), 0);
        _expectVelocityRevert(claude, good, garbage);
        bytes memory zeros = new bytes(65);
        _expectVelocityRevert(claude, good, zeros);

        // (d) tampered payload: signature over tier 1 but submitted claiming a different watermark
        IPolicyVault.RiskAttestation memory tampered = _att(claude, 1, good.validUntil, gen);
        tampered.dataWatermark = keccak256("other");
        assertEq(vault.effectiveTier(tampered, goodSig, claude), 0);

        // (e) missing attestation
        _expectVelocityRevert(claude, _noAtt(), "");

        // The genuine one does lift the cap — proves the fallbacks above were what blocked payment
        bytes32 r = _payWithAtt(claude, SVC_B, PRICE_B, good, goodSig);
        assertTrue(vault.isRequestIdUsed(r));
    }

    function test_RevertWhen_AttestationFromWrongSigner() public {
        _burst(claude, 25);
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        _expectVelocityRevert(claude, a, _sign(a, 0xC0FFEE));
    }

    function test_AttestationForWrongSessionFallsBack() public {
        _burst(claude, 25);
        // Attestation issued to codex cannot be used by claude (both have generation 1)
        IPolicyVault.RiskAttestation memory a = _att(codex, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 0);
        _expectVelocityRevert(claude, a, sig);
        // ...but codex can use it
        _payWithAtt(codex, SVC_B, PRICE_B, a, sig);
    }

    function test_AttestationFromPreviousGenerationFallsBack() public {
        IPolicyVault.RiskAttestation memory oldAtt = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory oldSig = _sign(oldAtt, attestorPk);
        vm.startPrank(owner);
        vault.revokeSession(claude);
        vault.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        assertEq(vault.getSession(claude).generation, 2);
        _burst(claude, 25);
        assertEq(vault.effectiveTier(oldAtt, oldSig, claude), 0);
        _expectVelocityRevert(claude, oldAtt, oldSig);
    }

    /// #8
    function test_AttestorCannotBypassOwnerHardLimit() public {
        _burst(claude, 25); // at tier-0 cap
        uint64 gen = 1;

        // (a) tier above Owner maxTier (=1) is invalid -> tier 0
        IPolicyVault.RiskAttestation memory t2 = _att(claude, 2, uint48(block.timestamp + 1 hours), gen);
        bytes memory t2Sig = _sign(t2, attestorPk);
        assertEq(vault.effectiveTier(t2, t2Sig, claude), 0);
        _expectVelocityRevert(claude, t2, t2Sig);

        // (b) even with a valid high tier, ownerCap is still enforced
        vm.startPrank(owner);
        vault.setMaxTier(2);
        vault.setOwnerCap(vault.ownerSpent() + PRICE_B); // room for exactly one more payment
        vm.stopPrank();
        assertEq(vault.effectiveTier(t2, t2Sig, claude), 2);
        _payWithAtt(claude, SVC_B, PRICE_B, t2, t2Sig);
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.OwnerCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, t2, t2Sig);

        // (c) tier never bypasses per-tx or session caps either
        vm.startPrank(owner);
        vault.setOwnerCap(OWNER_CAP);
        vault.createSession(stranger, PRICE_A, PRICE_A, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        IPolicyVault.RiskAttestation memory s2 = _att(stranger, 2, uint48(block.timestamp + 1 hours), 1);
        bytes memory s2Sig = _sign(s2, attestorPk);
        vm.prank(stranger);
        vm.expectRevert(IPolicyVault.PerTxCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, s2, s2Sig);
        _payWithAtt(stranger, SVC_A, PRICE_A, s2, s2Sig);
        vm.prank(stranger);
        vm.expectRevert(IPolicyVault.SessionCapExceeded.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, s2, s2Sig);

        // (d) the attestor itself has no Owner powers and is not a session
        vm.startPrank(attestor);
        vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
        vault.withdraw(1);
        vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
        vault.setMaxTier(255);
        vm.expectRevert(IPolicyVault.InvalidSession.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, t2, t2Sig);
        vm.stopPrank();

        // (e) lowering maxTier immediately invalidates outstanding higher-tier attestations
        vm.prank(owner);
        vault.setMaxTier(1);
        assertEq(vault.effectiveTier(t2, t2Sig, claude), 0);
    }

    /// #9 — also the core product demo: two runtimes, one budget.
    function test_RevokeSessionDoesNotAffectOtherSessions() public {
        // Claude's payment is immediately visible in the shared state Codex is subject to
        uint256 accBefore = vault.currentAccumulator();
        _pay(claude, SVC_B, PRICE_B);
        assertEq(vault.ownerSpent(), PRICE_B);
        assertEq(vault.currentAccumulator(), accBefore + PRICE_B * 1e18);
        assertEq(vault.getSession(codex).spent, 0, "codex session counter independent");

        vm.prank(owner);
        vault.revokeSession(claude);

        // Claude is blocked
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.SessionRevoked.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");

        // Codex keeps paying from the same budget
        IPolicyVault.SessionView memory cBefore = vault.getSession(codex);
        assertFalse(cBefore.revoked);
        _pay(codex, SVC_A, PRICE_A);
        _pay(codex, SVC_B, PRICE_B);
        assertEq(vault.getSession(codex).spent, PRICE_A + PRICE_B);
        assertEq(vault.ownerSpent(), PRICE_B + PRICE_A + PRICE_B);
        assertTrue(vault.isServiceAllowed(codex, SVC_A));
    }

    // =====================================================================
    // Owner controls
    // =====================================================================

    function test_RevertWhen_NonOwnerCallsOwnerFunctions() public {
        bytes32[] memory ids = _allow();
        address[3] memory callers = [stranger, claude, attestor];
        for (uint256 i; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.deposit(1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.withdraw(1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.setOwnerCap(1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.setVelocity(1, 1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.setTierVelocityCap(1, 1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.setMaxTier(1);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.setAttestor(callers[i]);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.createSession(callers[i], 1, 1, uint48(block.timestamp + 1), ids);
            vm.expectRevert(IPolicyVault.UnauthorizedOwner.selector);
            vault.revokeSession(codex);
            vm.stopPrank();
        }
    }

    function test_OwnerIsDeployerAndImmutable() public view {
        assertEq(vault.owner(), owner);
    }

    function test_DepositWithdraw() public {
        vm.startPrank(owner);
        uint256 ob = token.balanceOf(owner);
        vault.deposit(5 * ONE);
        assertEq(token.balanceOf(address(vault)), DEPOSIT + 5 * ONE);
        vault.withdraw(DEPOSIT + 5 * ONE);
        assertEq(token.balanceOf(owner), ob + DEPOSIT);
        assertEq(token.balanceOf(address(vault)), 0);
        vm.expectRevert(IPolicyVault.InsufficientVaultBalance.selector);
        vault.withdraw(1);
        vm.expectRevert(IPolicyVault.ZeroAmount.selector);
        vault.deposit(0);
        vm.expectRevert(IPolicyVault.ZeroAmount.selector);
        vault.withdraw(0);
        vm.stopPrank();
    }

    function test_OwnerCapIsLifetimeAndNotResetByDeposit() public {
        vm.prank(owner);
        vault.setOwnerCap(3 * ONE);
        _pay(claude, SVC_B, PRICE_B);
        _pay(codex, SVC_A, PRICE_A); // spent == cap
        vm.prank(owner);
        vault.deposit(100 * ONE); // more funds, same cap
        assertEq(vault.ownerCap(), 3 * ONE);
        assertEq(vault.ownerSpent(), 3 * ONE);
        bytes32 r = _nextReq();
        vm.prank(codex);
        vm.expectRevert(IPolicyVault.OwnerCapExceeded.selector);
        vault.pay(SVC_A, r, PRICE_A, 1, _noAtt(), "");

        // Cannot lower below spent; raising does not reset spent
        vm.startPrank(owner);
        vm.expectRevert(IPolicyVault.OwnerCapBelowSpent.selector);
        vault.setOwnerCap(3 * ONE - 1);
        vault.setOwnerCap(4 * ONE);
        vm.stopPrank();
        assertEq(vault.ownerSpent(), 3 * ONE);
        _pay(codex, SVC_A, PRICE_A);
        assertEq(vault.ownerSpent(), 4 * ONE);
    }

    function test_RevertWhen_OwnerCapExceeded() public {
        vm.prank(owner);
        vault.setOwnerCap(PRICE_B - 1);
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.OwnerCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, _noAtt(), "");
    }

    function test_RevertWhen_InvalidVelocityConfig() public {
        uint256 maxHalfLife = vault.MAX_HALF_LIFE();
        uint256 maxCap = vault.MAX_VELOCITY_CAP();
        vm.startPrank(owner);
        vm.expectRevert(IPolicyVault.InvalidHalfLife.selector);
        vault.setVelocity(1, 0);
        vm.expectRevert(IPolicyVault.InvalidHalfLife.selector);
        vault.setVelocity(1, maxHalfLife + 1);
        vm.expectRevert(IPolicyVault.InvalidVelocityCap.selector);
        vault.setVelocity(maxCap + 1, 1);
        vm.stopPrank();
    }

    function test_RevertWhen_VelocityNotConfigured() public {
        vm.startPrank(owner);
        PolicyVault fresh = new PolicyVault(IERC20(address(token)), IServiceRegistry(address(registry)));
        token.approve(address(fresh), type(uint256).max);
        fresh.deposit(10 * ONE);
        fresh.setOwnerCap(10 * ONE);
        fresh.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.VelocityNotConfigured.selector);
        fresh.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_SetVelocityCheckpointsAccumulator() public {
        _burst(claude, 20); // 40
        vm.warp(block.timestamp + HALF_LIFE); // ~20
        vm.prank(owner);
        vault.setVelocity(BASE_VELOCITY, 100 * HALF_LIFE); // much slower decay from now on
        assertApproxEqRel(vault.currentAccumulator(), 20 * ONE * 1e18, 1e6);
        vm.warp(block.timestamp + HALF_LIFE);
        // decays per the new half-life only (1/100 of a half-life)
        assertGt(vault.currentAccumulator(), 19 * ONE * 1e18);
    }

    function test_TierConfigurationBoundaries() public {
        uint256 maxCap = vault.MAX_VELOCITY_CAP();
        vm.startPrank(owner);
        vm.expectRevert(IPolicyVault.InvalidTier.selector);
        vault.setTierVelocityCap(0, 1);
        vm.expectRevert(IPolicyVault.InvalidVelocityCap.selector);
        vault.setTierVelocityCap(1, maxCap + 1);
        vault.setTierVelocityCap(255, 7);
        assertEq(vault.tierVelocityCap(255), 7);
        vault.setMaxTier(255);
        vault.setMaxTier(0); // disables all attestations
        vm.stopPrank();

        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1), 1);
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 0, "maxTier 0 => everything tier 0");

        // An attested tier-0 is just tier 0; attestor unset => tier 0
        vm.prank(owner);
        vault.setMaxTier(1);
        assertEq(vault.effectiveTier(a, sig, claude), 1);
        IPolicyVault.RiskAttestation memory z = _att(claude, 0, uint48(block.timestamp + 1), 1);
        assertEq(vault.effectiveTier(z, _sign(z, attestorPk), claude), 0);
        vm.prank(owner);
        vault.setAttestor(address(0));
        assertEq(vault.effectiveTier(a, sig, claude), 0);
    }

    function test_AttestationValidUntilIsInclusive() public {
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp), 1);
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 1);
        vm.warp(block.timestamp + 1);
        assertEq(vault.effectiveTier(a, sig, claude), 0);
    }

    function test_ReceiptContainsVerificationFields() public {
        uint64 gen = vault.getSession(claude).generation;
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), gen);
        bytes memory sig = _sign(a, attestorPk);
        bytes32 r = keccak256("receipt-req");
        vm.expectEmit(true, true, true, true, address(vault));
        emit IPolicyVault.Receipt(
            owner, claude, SVC_B, r, payee, PRICE_B, 1, 1, keccak256("dataset-v1"), gen, block.timestamp
        );
        vm.prank(claude);
        vault.pay(SVC_B, r, PRICE_B, 1, a, sig);

        // fallback receipts record tier 0 and zero watermark
        bytes32 r2 = keccak256("receipt-req-2");
        vm.expectEmit(true, true, true, true, address(vault));
        emit IPolicyVault.Receipt(owner, codex, SVC_A, r2, payee, PRICE_A, 1, 0, bytes32(0), 1, block.timestamp);
        vm.prank(codex);
        vault.pay(SVC_A, r2, PRICE_A, 1, a, sig); // claude's attestation is invalid for codex
    }

    // =====================================================================
    // Sessions
    // =====================================================================

    function test_RevertWhen_InvalidSessionCreation() public {
        bytes32[] memory ids = _allow();
        bytes32[] memory empty = new bytes32[](0);
        bytes32[] memory zeroId = new bytes32[](1);
        uint48 exp = uint48(block.timestamp + 1 days);
        vm.startPrank(owner);
        vm.expectRevert(IPolicyVault.ZeroAddress.selector);
        vault.createSession(address(0), 1, 1, exp, ids);
        vm.expectRevert(IPolicyVault.InvalidSessionConfig.selector);
        vault.createSession(stranger, 0, 1, exp, ids);
        vm.expectRevert(IPolicyVault.InvalidSessionConfig.selector);
        vault.createSession(stranger, 2, 1, exp, ids);
        vm.expectRevert(IPolicyVault.InvalidExpiry.selector);
        vault.createSession(stranger, 1, 1, uint48(block.timestamp), ids);
        vm.expectRevert(IPolicyVault.EmptyAllowlist.selector);
        vault.createSession(stranger, 1, 1, exp, empty);
        vm.expectRevert(IPolicyVault.InvalidSessionConfig.selector);
        vault.createSession(stranger, 1, 1, exp, zeroId);
        // active session cannot be silently overwritten
        vm.expectRevert(IPolicyVault.SessionStillActive.selector);
        vault.createSession(claude, 1, 1, exp, ids);
        vm.stopPrank();
    }

    function test_RevertWhen_RevokeInvalid() public {
        vm.startPrank(owner);
        vm.expectRevert(IPolicyVault.InvalidSession.selector);
        vault.revokeSession(stranger);
        vault.revokeSession(claude);
        vm.expectRevert(IPolicyVault.SessionRevoked.selector);
        vault.revokeSession(claude);
        vm.stopPrank();
    }

    function test_RevertWhen_UnknownSessionPays() public {
        vm.prank(stranger);
        vm.expectRevert(IPolicyVault.InvalidSession.selector);
        vault.pay(SVC_A, bytes32("x"), PRICE_A, 1, _noAtt(), "");
    }

    function test_SessionRecreationIsolatesGenerations() public {
        // gen 1 allows SVC_A and SVC_B and has spent something
        _pay(claude, SVC_B, PRICE_B);
        vm.warp(block.timestamp + 8 days); // expired
        bytes32[] memory onlyA = new bytes32[](1);
        onlyA[0] = SVC_A;
        vm.prank(owner);
        vault.createSession(claude, PRICE_A, 3 * ONE, uint48(block.timestamp + 1 days), onlyA);

        IPolicyVault.SessionView memory sv = vault.getSession(claude);
        assertEq(sv.generation, 2);
        assertEq(sv.spent, 0, "fresh session cap for new generation");
        assertEq(sv.sessionCap, 3 * ONE);
        assertFalse(sv.revoked);
        // old allowlist entry does not leak into gen 2
        assertFalse(vault.isServiceAllowed(claude, SVC_B));
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.ServiceNotAllowed.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, _noAtt(), "");
        _pay(claude, SVC_A, PRICE_A);
        // lifetime owner spending persists across session generations
        assertEq(vault.ownerSpent(), PRICE_B + PRICE_A);
    }

    function test_RevokedSessionCanBeRecreated() public {
        vm.startPrank(owner);
        vault.revokeSession(claude);
        vault.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        _pay(claude, SVC_A, PRICE_A);
        assertEq(vault.getSession(claude).generation, 2);
    }

    // =====================================================================
    // Payment checks
    // =====================================================================

    function test_RevertWhen_ServiceNotAllowed() public {
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.ServiceNotAllowed.selector);
        vault.pay(SVC_C, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_RevertWhen_ServiceUnknownOrDeactivated() public {
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.ServiceUnavailable.selector);
        vault.pay(keccak256("nope"), bytes32("r"), PRICE_A, 1, _noAtt(), "");

        vm.prank(provider);
        registry.deactivateService(SVC_A);
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.ServiceUnavailable.selector);
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_RevertWhen_PriceMismatch() public {
        vm.prank(provider);
        registry.updateService(SVC_A, payee, PRICE_A + 1); // version 2
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.PriceMismatch.selector);
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 2, _noAtt(), "");
    }

    function test_RevertWhen_ServiceVersionMismatch() public {
        // Provider swaps payee without changing price: price check alone would not catch it
        address evil = makeAddr("evil");
        vm.prank(provider);
        registry.updateService(SVC_A, evil, PRICE_A);
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.ServiceVersionMismatch.selector);
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
        assertEq(token.balanceOf(evil), 0);
    }

    function test_RevertWhen_PerTxCapExceeded() public {
        vm.prank(provider);
        registry.updateService(SVC_A, payee, PER_TX + 1);
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.PerTxCapExceeded.selector);
        vault.pay(SVC_A, bytes32("r"), PER_TX + 1, 2, _noAtt(), "");
    }

    function test_RevertWhen_SessionCapExceeded() public {
        vm.prank(owner);
        vault.createSession(stranger, PRICE_B, 3 * ONE, uint48(block.timestamp + 1 days), _allow());
        _pay(stranger, SVC_B, PRICE_B);
        _pay(stranger, SVC_A, PRICE_A); // exactly at cap
        vm.prank(stranger);
        vm.expectRevert(IPolicyVault.SessionCapExceeded.selector);
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_RevertWhen_InsufficientVaultBalance() public {
        vm.prank(owner);
        vault.withdraw(DEPOSIT - 1);
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.InsufficientVaultBalance.selector);
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_RevertWhen_PayeeIsVault() public {
        bytes32 id = keccak256("self");
        vm.prank(provider);
        registry.registerService(id, address(vault), PRICE_A);
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = id;
        vm.prank(owner);
        vault.createSession(stranger, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), ids);
        vm.prank(stranger);
        vm.expectRevert(IPolicyVault.InvalidPayee.selector);
        vault.pay(id, bytes32("r"), PRICE_A, 1, _noAtt(), "");
    }

    function test_FailedPaymentLeavesNoStateChange() public {
        _pay(claude, SVC_A, PRICE_A);
        uint256 spent = vault.ownerSpent();
        uint256 acc = vault.currentAccumulator();
        bytes32 r = _nextReq();
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.PriceMismatch.selector);
        vault.pay(SVC_A, r, PRICE_A + 1, 1, _noAtt(), "");
        assertEq(vault.ownerSpent(), spent);
        assertEq(vault.currentAccumulator(), acc);
        assertFalse(vault.isRequestIdUsed(r));
    }

    // =====================================================================
    // Token transfer failures and reentrancy
    // =====================================================================

    function test_RevertWhen_FeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        _deployVault(IERC20(address(fot)), false);
        vm.prank(claude);
        vm.expectRevert(IPolicyVault.TokenTransferMismatch.selector);
        vault.pay(SVC_B, bytes32("r"), PRICE_B, 1, _noAtt(), "");
        assertEq(vault.ownerSpent(), 0);
    }

    function test_RevertWhen_TokenReturnsFalse() public {
        ReturnFalseToken rf = new ReturnFalseToken();
        _deployVault(IERC20(address(rf)));
        rf.setFail(true);
        vm.prank(claude);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(rf)));
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
        assertEq(vault.ownerSpent(), 0);
        assertFalse(vault.isRequestIdUsed(bytes32("r")));
    }

    function test_RevertWhen_TokenTransferReverts() public {
        RevertingToken rt = new RevertingToken();
        _deployVault(IERC20(address(rt)));
        rt.setFail(true);
        vm.prank(claude);
        vm.expectRevert(bytes("transfer disabled"));
        vault.pay(SVC_A, bytes32("r"), PRICE_A, 1, _noAtt(), "");
        assertEq(vault.getSession(claude).spent, 0);
    }

    function test_ReentrancyIsBlocked() public {
        ReentrantToken rt = new ReentrantToken();
        _deployVault(IERC20(address(rt)));
        // Make the token itself a valid session so the only thing stopping re-entry is the guard
        vm.prank(owner);
        vault.createSession(address(rt), PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        IPayLike.RiskAttestation memory none;
        rt.arm(address(vault), abi.encodeCall(IPayLike.pay, (SVC_A, bytes32("inner"), PRICE_A, 1, none, "")));

        _pay(claude, SVC_A, PRICE_A);
        assertTrue(rt.reentryAttempted());
        assertFalse(rt.reentrySucceeded());
        assertEq(
            bytes4(rt.reentryRevertData()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector, "blocked by guard"
        );
        assertEq(vault.ownerSpent(), PRICE_A, "only the outer payment counted");
        assertFalse(vault.isRequestIdUsed(bytes32("inner")));
    }

    // =====================================================================
    // Fuzz
    // =====================================================================

    function testFuzz_SharedAccumulatorAcrossSessions(uint8 nClaude, uint8 nCodex) public {
        nClaude = uint8(bound(nClaude, 0, 25));
        nCodex = uint8(bound(nCodex, 0, 25 - nClaude));
        _burst(claude, nClaude);
        _burst(codex, nCodex);
        assertEq(vault.currentAccumulator(), uint256(nClaude + nCodex) * PRICE_B * 1e18);
        assertEq(vault.ownerSpent(), vault.getSession(claude).spent + vault.getSession(codex).spent);
    }

    function testFuzz_ForgedAttestationNeverRaisesTier(uint256 pk, uint8 tier, uint48 validUntil) public view {
        pk = bound(pk, 1, 115792089237316195423570985008687907852837564279074904382605163141518161494336);
        vm.assume(vm.addr(pk) != attestor);
        IPolicyVault.RiskAttestation memory a = _att(claude, tier, validUntil, 1);
        assertEq(vault.effectiveTier(a, _sign(a, pk), claude), 0);
    }

    function testFuzz_RandomSignatureBytesNeverRaiseTier(bytes calldata sig) public view {
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1), 1);
        assertEq(vault.effectiveTier(a, sig, claude), 0);
    }

    // =====================================================================
    // Phase 1.1: exact accounting on deposit / withdraw
    // =====================================================================

    function test_RevertWhen_DepositWithFeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        _deployVault(IERC20(address(fot)), false);
        uint256 ownerBefore = fot.balanceOf(owner);
        uint256 vaultBefore = fot.balanceOf(address(vault));
        uint256 supplyBefore = fot.totalSupply();
        vm.prank(owner);
        vm.expectRevert(IPolicyVault.TokenTransferMismatch.selector);
        vault.deposit(100 * ONE);
        // atomic: nothing moved, nothing burned
        assertEq(fot.balanceOf(owner), ownerBefore);
        assertEq(fot.balanceOf(address(vault)), vaultBefore);
        assertEq(fot.totalSupply(), supplyBefore);
    }

    function test_RevertWhen_WithdrawWithFeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        _deployVault(IERC20(address(fot)), false);
        uint256 ownerBefore = fot.balanceOf(owner);
        uint256 vaultBefore = fot.balanceOf(address(vault));
        vm.prank(owner);
        vm.expectRevert(IPolicyVault.TokenTransferMismatch.selector);
        vault.withdraw(100 * ONE);
        assertEq(fot.balanceOf(owner), ownerBefore);
        assertEq(fot.balanceOf(address(vault)), vaultBefore);
    }

    function testFuzz_DepositWithdrawExactDeltas(uint256 amount) public {
        amount = bound(amount, 1, DEPOSIT);
        uint256 ownerBefore = token.balanceOf(owner);
        uint256 vaultBefore = token.balanceOf(address(vault));
        vm.startPrank(owner);
        vault.deposit(amount);
        assertEq(ownerBefore - token.balanceOf(owner), amount);
        assertEq(token.balanceOf(address(vault)) - vaultBefore, amount);
        vault.withdraw(amount);
        vm.stopPrank();
        assertEq(token.balanceOf(owner), ownerBefore);
        assertEq(token.balanceOf(address(vault)), vaultBefore);
    }

    function test_RevertWhen_DepositOrWithdrawTokenReturnsFalse() public {
        ReturnFalseToken rf = new ReturnFalseToken();
        _deployVault(IERC20(address(rf)));
        rf.setFail(true);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(rf)));
        vault.withdraw(ONE);
    }

    // =====================================================================
    // Phase 1.1: attestation TTL and attestor epoch
    // =====================================================================

    function test_ValidAttestationWithinMaxTtl() public {
        _burst(claude, 25); // at tier-0 cap
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        assertEq(a.validUntil - a.issuedAt, vault.MAX_ATTESTATION_TTL(), "exactly at the limit");
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 1);
        _payWithAtt(claude, SVC_B, PRICE_B, a, sig);
        // still valid at the inclusive end of its window
        vm.warp(a.validUntil);
        assertEq(vault.effectiveTier(a, sig, claude), 1);
        vm.warp(uint256(a.validUntil) + 1);
        assertEq(vault.effectiveTier(a, sig, claude), 0);
    }

    function test_AttestationExceedingMaxTtlFallsBack() public {
        _burst(claude, 25);
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours + 1), 1);
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 0, "1h + 1s lifetime rejected");
        _expectVelocityRevert(claude, a, sig);

        // Waiting does not help: the lifetime is bound to issuedAt, not to the current time
        vm.warp(block.timestamp + 30 minutes);
        assertEq(vault.effectiveTier(a, sig, claude), 0);

        // Future-dated issuedAt is rejected too (cannot pre-sign a window starting later)
        IPolicyVault.RiskAttestation memory f = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        f.issuedAt = uint48(block.timestamp + 1);
        assertEq(vault.effectiveTier(f, _sign(f, attestorPk), claude), 0);

        // validUntil before issuedAt is rejected
        IPolicyVault.RiskAttestation memory inv = _att(claude, 1, uint48(block.timestamp), 1);
        inv.issuedAt = uint48(block.timestamp);
        inv.validUntil = uint48(block.timestamp - 1);
        assertEq(vault.effectiveTier(inv, _sign(inv, attestorPk), claude), 0);
    }

    function testFuzz_TtlAboveMaxNeverRaisesTier(uint48 lifetime, uint48 elapsed) public {
        lifetime = uint48(bound(lifetime, 1 hours + 1, 365 days));
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + lifetime), 1);
        bytes memory sig = _sign(a, attestorPk);
        vm.warp(block.timestamp + bound(elapsed, 0, lifetime));
        assertEq(vault.effectiveTier(a, sig, claude), 0);
    }

    function test_AttestationFromPreviousEpochFallsBack() public {
        _burst(claude, 25);
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory sig = _sign(a, attestorPk);
        assertEq(vault.effectiveTier(a, sig, claude), 1);
        uint64 epochBefore = vault.attestorEpoch();

        // Owner "resets" the same attestor: epoch bumps and the outstanding attestation dies
        vm.expectEmit(true, true, false, true, address(vault));
        emit IPolicyVault.AttestorSet(attestor, epochBefore + 1);
        vm.prank(owner);
        vault.setAttestor(attestor);
        assertEq(vault.attestorEpoch(), epochBefore + 1);
        assertEq(vault.effectiveTier(a, sig, claude), 0);
        _expectVelocityRevert(claude, a, sig);

        // A fresh attestation for the new epoch works
        IPolicyVault.RiskAttestation memory b = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        assertEq(b.attestorEpoch, epochBefore + 1);
        _payWithAtt(claude, SVC_B, PRICE_B, b, _sign(b, attestorPk));
    }

    function test_AttestorRotationAtoBtoA() public {
        uint256 pkB = 0xB0B;
        address attestorB = vm.addr(pkB);

        // Epoch e: A signs
        IPolicyVault.RiskAttestation memory aOld = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory aOldSig = _sign(aOld, attestorPk);
        assertEq(vault.effectiveTier(aOld, aOldSig, claude), 1);

        // e+1: rotate to B. A's signature dead; B's works; B cannot sign for an old epoch.
        vm.prank(owner);
        vault.setAttestor(attestorB);
        assertEq(vault.effectiveTier(aOld, aOldSig, claude), 0, "A after rotation to B");
        IPolicyVault.RiskAttestation memory bAtt = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory bSig = _sign(bAtt, pkB);
        assertEq(vault.effectiveTier(bAtt, bSig, claude), 1, "B in its epoch");
        IPolicyVault.RiskAttestation memory bForOld = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bForOld.attestorEpoch = aOld.attestorEpoch;
        assertEq(vault.effectiveTier(bForOld, _sign(bForOld, pkB), claude), 0, "B backdating epoch");

        // e+2: rotate back to A. A's OLD signature must stay dead; B's is dead too.
        vm.prank(owner);
        vault.setAttestor(attestor);
        assertEq(vault.attestorEpoch(), aOld.attestorEpoch + 2);
        assertEq(vault.effectiveTier(aOld, aOldSig, claude), 0, "old A signature after A->B->A");
        assertEq(vault.effectiveTier(bAtt, bSig, claude), 0, "B after rotation back");
        IPolicyVault.RiskAttestation memory aNew = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        assertEq(vault.effectiveTier(aNew, _sign(aNew, attestorPk), claude), 1, "fresh A signature");
    }

    function test_ReusingOldSignatureAfterRotationCannotPay() public {
        _burst(claude, 25);
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory sig = _sign(a, attestorPk);
        _payWithAtt(claude, SVC_B, PRICE_B, a, sig); // used once, legitimately (52 <= tier-1 cap 100)

        vm.startPrank(owner);
        vault.setAttestor(address(0)); // disable
        vault.setAttestor(attestor); // re-enable same key: epoch +2
        vm.stopPrank();
        _expectVelocityRevert(claude, a, sig);

        // Sanity: the attestation's other bindings are unchanged; only the epoch differs
        a.attestorEpoch = vault.attestorEpoch();
        assertEq(vault.effectiveTier(a, sig, claude), 0, "editing the epoch breaks the signature");
    }

    function test_EpochAndGenerationBindingsAreIndependent() public {
        // Valid epoch but stale generation still falls back
        IPolicyVault.RiskAttestation memory a = _att(claude, 1, uint48(block.timestamp + 1 hours), 1);
        bytes memory sig = _sign(a, attestorPk);
        vm.startPrank(owner);
        vault.revokeSession(claude);
        vault.createSession(claude, PER_TX, SESSION_CAP, uint48(block.timestamp + 1 days), _allow());
        vm.stopPrank();
        assertEq(vault.attestorEpoch(), a.attestorEpoch, "epoch unchanged by session ops");
        assertEq(vault.effectiveTier(a, sig, claude), 0, "generation 1 attestation on generation 2");
    }

    // =====================================================================
    // helpers
    // =====================================================================

    function _expectVelocityRevert(address key, IPolicyVault.RiskAttestation memory a, bytes memory sig) internal {
        bytes32 r = _nextReq();
        vm.prank(key);
        vm.expectRevert(IPolicyVault.VelocityCapExceeded.selector);
        vault.pay(SVC_B, r, PRICE_B, 1, a, sig);
    }
}
