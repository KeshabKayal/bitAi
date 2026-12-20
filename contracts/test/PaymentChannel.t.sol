// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";

contract RejectingPayer {
    // A payer contract that refuses ETH: its refund must be parked, not block the close.
    function openOn(PaymentChannel pc, uint64 duration) external payable returns (bytes32) {
        return pc.open{value: msg.value}(duration);
    }

    receive() external payable {
        revert("no ETH");
    }
}

contract PaymentChannelTest is Test {
    PaymentChannel pc;

    address payee = makeAddr("payee");
    address keeper = makeAddr("keeper");
    uint256 payerKey = 0xA11CE;
    address payer;
    uint256 attackerKey = 0xBAD;

    uint256 constant DEPOSIT = 1 ether;
    uint64 constant DURATION = 1 days;

    function setUp() public {
        pc = new PaymentChannel(payee, keeper);
        payer = vm.addr(payerKey);
        vm.deal(payer, 10 ether);
    }

    // ---- helpers ----

    function _open() internal returns (bytes32 id) {
        vm.prank(payer);
        id = pc.open{value: DEPOSIT}(DURATION);
    }

    function _sign(uint256 key, bytes32 id, uint256 amount) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, pc.voucherDigest(id, amount));
        return abi.encodePacked(r, s, v);
    }

    function _close(bytes32 id, uint256 amount, bytes memory sig) internal {
        vm.prank(keeper);
        pc.close(id, amount, sig);
    }

    // ---- open ----

    function test_Open_RecordsChannel() public {
        bytes32 id = _open();
        (address p, uint64 expiresAt, bool closed, uint256 deposit, uint256 claimed) = pc.channels(id);
        assertEq(p, payer);
        assertEq(expiresAt, block.timestamp + DURATION);
        assertFalse(closed);
        assertEq(deposit, DEPOSIT);
        assertEq(claimed, 0);
        assertEq(address(pc).balance, DEPOSIT);
    }

    function test_Open_RejectsZeroDepositAndBadDuration() public {
        vm.startPrank(payer);
        vm.expectRevert(PaymentChannel.ZeroDeposit.selector);
        pc.open(DURATION);
        vm.expectRevert(PaymentChannel.InvalidDuration.selector);
        pc.open{value: 1}(1 minutes);
        vm.expectRevert(PaymentChannel.InvalidDuration.selector);
        pc.open{value: 1}(31 days);
        vm.stopPrank();
    }

    // ---- 1. valid close ----

    function test_ValidClose_PaysPayeeAndRefundsPayer() public {
        bytes32 id = _open();
        uint256 owed = 0.3 ether;
        uint256 payerBefore = payer.balance;

        _close(id, owed, _sign(payerKey, id, owed));

        assertEq(payee.balance, owed, "payee gets exactly the voucher amount");
        assertEq(payer.balance, payerBefore + DEPOSIT - owed, "payer gets the remainder");
        assertEq(address(pc).balance, 0);
        (,, bool closed,, uint256 claimed) = pc.channels(id);
        assertTrue(closed);
        assertEq(claimed, owed);
    }

    function test_ValidClose_LatestOfManyVouchers() public {
        bytes32 id = _open();
        // 100 task payments of 0.003 ETH: only the last cumulative voucher is submitted
        bytes memory sig;
        uint256 total;
        for (uint256 i = 1; i <= 100; i++) {
            total = i * 0.003 ether;
            sig = _sign(payerKey, id, total);
        }
        _close(id, total, sig);
        assertEq(payee.balance, 0.3 ether);
    }

    function test_ValidClose_AfterClaimPaysOnlyTheDifference() public {
        bytes32 id = _open();
        bytes memory sig01 = _sign(payerKey, id, 0.1 ether);
        vm.prank(keeper);
        pc.claim(id, 0.1 ether, sig01);
        assertEq(payee.balance, 0.1 ether);

        _close(id, 0.25 ether, _sign(payerKey, id, 0.25 ether));
        assertEq(payee.balance, 0.25 ether);
        assertEq(address(pc).balance, 0);
    }

    function test_Close_AtClaimedAmountNeedsNoSignature() public {
        bytes32 id = _open();
        uint256 payerBefore = payer.balance;
        _close(id, 0, ""); // early close in the payer's favour: full refund
        assertEq(payee.balance, 0);
        assertEq(payer.balance, payerBefore + DEPOSIT);
    }

    function test_Close_RefundToRejectingPayerIsParked() public {
        RejectingPayer rp = new RejectingPayer();
        // A contract can't sign, so close at 0: the whole deposit is refunded (parked)
        bytes32 id = rp.openOn{value: 1 ether}(pc, DURATION);
        _close(id, 0, "");
        assertEq(pc.pendingRefunds(address(rp)), 1 ether);
    }

    // ---- 2. stale voucher rejected ----

    function test_StaleVoucher_LowerThanClaimedOnClose() public {
        bytes32 id = _open();
        bytes memory latest = _sign(payerKey, id, 0.5 ether);
        bytes memory older = _sign(payerKey, id, 0.2 ether);
        vm.prank(keeper);
        pc.claim(id, 0.5 ether, latest);

        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.StaleVoucher.selector);
        pc.close(id, 0.2 ether, older);
    }

    function test_StaleVoucher_ClaimNotAboveClaimed() public {
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, 0.5 ether);
        bytes memory lower = _sign(payerKey, id, 0.4 ether);
        vm.startPrank(keeper);
        pc.claim(id, 0.5 ether, sig);
        vm.expectRevert(PaymentChannel.StaleVoucher.selector);
        pc.claim(id, 0.5 ether, sig); // replay
        vm.expectRevert(PaymentChannel.StaleVoucher.selector);
        pc.claim(id, 0.4 ether, lower);
        vm.stopPrank();
    }

    function test_StaleVoucher_ClosedChannelRejectsEverything() public {
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, 0.1 ether);
        _close(id, 0.1 ether, sig);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.ChannelIsClosed.selector);
        pc.close(id, 0.1 ether, sig);
    }

    // ---- 3. bad signature rejected ----

    function test_BadSignature_WrongSigner() public {
        bytes32 id = _open();
        bytes memory sig = _sign(attackerKey, id, 0.5 ether);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, 0.5 ether, sig);
    }

    function test_BadSignature_VoucherForAnotherChannel() public {
        bytes32 id1 = _open();
        bytes32 id2 = _open();
        bytes memory sigForId1 = _sign(payerKey, id1, 0.5 ether);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id2, 0.5 ether, sigForId1);
    }

    function test_BadSignature_MalleableHighS() public {
        bytes32 id = _open();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, pc.voucherDigest(id, 0.5 ether));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, 0.5 ether, flipped);
    }

    function test_BadSignature_WrongLength() public {
        bytes32 id = _open();
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, 0.5 ether, hex"1234");
    }

    // ---- 4. overspend rejected ----

    function test_Overspend_VoucherAboveDeposit() public {
        bytes32 id = _open();
        uint256 tooMuch = DEPOSIT + 1;
        bytes memory sig = _sign(payerKey, id, tooMuch); // even a validly signed one
        vm.startPrank(keeper);
        vm.expectRevert(PaymentChannel.Overspend.selector);
        pc.close(id, tooMuch, sig);
        vm.expectRevert(PaymentChannel.Overspend.selector);
        pc.claim(id, tooMuch, sig);
        vm.stopPrank();
    }

    // ---- 5. timeout refund ----

    function test_Timeout_PayerReclaimsAfterExpiry() public {
        bytes32 id = _open();
        uint256 payerBefore = payer.balance;

        vm.prank(payer);
        vm.expectRevert(PaymentChannel.ChannelNotExpired.selector);
        pc.reclaim(id);

        vm.warp(block.timestamp + DURATION);
        vm.prank(payer);
        pc.reclaim(id);
        assertEq(payer.balance, payerBefore + DEPOSIT);
        assertEq(payee.balance, 0);
    }

    function test_Timeout_ReclaimReturnsOnlyUnclaimed() public {
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, 0.4 ether);
        vm.prank(keeper);
        pc.claim(id, 0.4 ether, sig);
        uint256 payerBefore = payer.balance;

        vm.warp(block.timestamp + DURATION);
        vm.prank(payer);
        pc.reclaim(id);
        assertEq(payer.balance, payerBefore + 0.6 ether);
        assertEq(payee.balance, 0.4 ether);
    }

    function test_Timeout_KeeperCannotActAfterExpiry() public {
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, 0.5 ether);
        vm.warp(block.timestamp + DURATION);
        vm.startPrank(keeper);
        vm.expectRevert(PaymentChannel.ChannelExpired.selector);
        pc.close(id, 0.5 ether, sig);
        vm.expectRevert(PaymentChannel.ChannelExpired.selector);
        pc.claim(id, 0.5 ether, sig);
        vm.stopPrank();
    }

    function test_Timeout_OnlyPayerCanReclaim() public {
        bytes32 id = _open();
        vm.warp(block.timestamp + DURATION);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.NotPayer.selector);
        pc.reclaim(id);
    }

    // ---- 6. keeper can't exceed the voucher ----

    function test_Keeper_CannotInflateSignedAmount() public {
        bytes32 id = _open();
        bytes memory sigFor01 = _sign(payerKey, id, 0.1 ether);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, 0.9 ether, sigFor01);
    }

    function test_Keeper_CannotTakeFundsWithoutVoucher() public {
        bytes32 id = _open();
        vm.startPrank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, 0.1 ether, "");
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.claim(id, 0.1 ether, "");
        vm.stopPrank();
    }

    function test_Keeper_NeverReceivesFunds() public {
        bytes32 id = _open();
        uint256 keeperBefore = keeper.balance;
        _close(id, 0.3 ether, _sign(payerKey, id, 0.3 ether));
        assertEq(keeper.balance, keeperBefore, "funds only go to payee and payer");
    }

    function test_OnlyKeeperCanClaimOrClose() public {
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, 0.1 ether);
        vm.startPrank(payee);
        vm.expectRevert(PaymentChannel.NotKeeper.selector);
        pc.close(id, 0.1 ether, sig);
        vm.expectRevert(PaymentChannel.NotKeeper.selector);
        pc.claim(id, 0.1 ether, sig);
        vm.stopPrank();
        vm.prank(payer); // payer can't close early with a stale voucher either
        vm.expectRevert(PaymentChannel.NotKeeper.selector);
        pc.close(id, 0, "");
    }

    /// For any signed amount and any amount the keeper tries to submit, the payee never
    /// receives more than the payer signed for.
    function testFuzz_Keeper_PayeeNeverExceedsSignedAmount(uint256 signedAmount, uint256 attempted) public {
        signedAmount = bound(signedAmount, 1, DEPOSIT);
        attempted = bound(attempted, 0, DEPOSIT * 2);
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, signedAmount);

        vm.prank(keeper);
        try pc.close(id, attempted, sig) {
            assertLe(payee.balance, signedAmount);
            assertTrue(attempted == signedAmount || attempted == 0);
        } catch {
            assertEq(payee.balance, 0);
        }
        // Funds are conserved: nothing is created or stuck beyond the deposit
        assertEq(payee.balance + address(pc).balance + (payer.balance - (10 ether - DEPOSIT)), DEPOSIT);
    }

    function testFuzz_BadSignature_AnyTamperedAmount(uint256 signedAmount, uint256 delta) public {
        signedAmount = bound(signedAmount, 1, DEPOSIT - 1);
        delta = bound(delta, 1, DEPOSIT - signedAmount);
        bytes32 id = _open();
        bytes memory sig = _sign(payerKey, id, signedAmount);
        vm.prank(keeper);
        vm.expectRevert(PaymentChannel.BadSignature.selector);
        pc.close(id, signedAmount + delta, sig);
    }
}
