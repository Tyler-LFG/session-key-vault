// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {Base} from "./Base.t.sol";
import {SessionVault} from "../src/SessionVault.sol";

contract SessionVaultTest is Base {
    // ---------------------------------------------------------------- deposits and withdrawals

    function test_DepositAndWithdraw() public {
        assertEq(vault.balanceOf(owner), 10e6);
        assertEq(vault.totalBalances(), 10e6);

        vm.expectEmit(address(vault));
        emit SessionVault.Withdrawn(owner, 4e6);
        vm.prank(owner);
        vault.withdraw(4e6);

        assertEq(vault.balanceOf(owner), 6e6);
        assertEq(vault.totalBalances(), 6e6);
        assertEq(token.balanceOf(owner), 4e6);
    }

    function test_RevertWhen_AmountIsZero() public {
        vm.expectRevert(SessionVault.ZeroAmount.selector);
        vault.deposit(0);
        vm.expectRevert(SessionVault.ZeroAmount.selector);
        vault.withdraw(0);
    }

    function test_RevertWhen_WithdrawingMoreThanBalance() public {
        vm.expectRevert(abi.encodeWithSelector(SessionVault.InsufficientBalance.selector, 10e6, 10e6 + 1));
        vm.prank(owner);
        vault.withdraw(10e6 + 1);
    }

    function test_RevertWhen_TokenTakesAFee() public {
        FeeToken fee = new FeeToken();
        SessionVault feeVault = new SessionVault(fee);
        fee.approve(address(feeVault), 100);
        vm.expectRevert(SessionVault.UnsupportedToken.selector);
        feeVault.deposit(100);
    }

    // ---------------------------------------------------------------- spending

    function test_SpendMovesMoneyToThePayee() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);

        vm.expectEmit(address(vault));
        emit SessionVault.GrantOpened(s.grantId, owner, payee, key);
        vm.expectEmit(address(vault));
        emit SessionVault.Spent(s.grantId, owner, payee, "order-1", 1e6);
        vm.prank(relayer);
        vault.spend(g, ownerSig, s, keySig);

        assertEq(vault.balanceOf(owner), 9e6);
        assertEq(vault.balanceOf(payee), 1e6);
        assertEq(vault.totalBalances(), 10e6);
        assertTrue(vault.isPaid(owner, payee, "order-1"));
        assertEq(vault.grantState(s.grantId).spent, 1e6);

        vm.prank(payee);
        vault.withdraw(1e6);
        assertEq(token.balanceOf(payee), 1e6);
    }

    function test_OwnerSignatureIsOnlyNeededOnce() public {
        SessionVault.Grant memory g = _grant();
        _pay(g, "order-1", 1e6);

        SessionVault.Spend memory s = _spend(g, "order-2", 1e6);
        vault.spend(g, "", s, _signSpend(s));
        assertEq(vault.balanceOf(payee), 2e6);
    }

    function test_RevertWhen_FirstUseHasNoOwnerSignature() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(SessionVault.BadOwnerSignature.selector);
        vault.spend(g, "", s, keySig);
    }

    function test_RevertWhen_GrantIsSignedBySomeoneElse() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory forged = _sign(keyPk, vault.hashGrant(g));
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(SessionVault.BadOwnerSignature.selector);
        vault.spend(g, forged, s, keySig);
    }

    function test_RevertWhen_SpendIsSignedByAnotherKey() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory wrong = _sign(0xBAD, vault.hashSpend(s));
        vm.expectRevert(SessionVault.BadKeySignature.selector);
        vault.spend(g, ownerSig, s, wrong);
        vm.expectRevert(SessionVault.BadKeySignature.selector);
        vault.spend(g, ownerSig, s, "not a signature");
    }

    /// A zero key must not match the zero address that a malformed signature recovers to.
    function test_RevertWhen_KeyIsZeroAndSignatureIsMalformed() public {
        SessionVault.Grant memory g = _grant();
        g.key = address(0);
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        vm.expectRevert(SessionVault.BadKeySignature.selector);
        vault.spend(g, ownerSig, s, new bytes(65));
    }

    function test_SameOrderIsNeverChargedTwice() public {
        SessionVault.Grant memory g = _grant();
        _pay(g, "order-1", 1e6);

        SessionVault.Spend memory again = _spend(g, "order-1", 5e5);
        bytes memory keySig = _signSpend(again);
        vm.expectRevert(abi.encodeWithSelector(SessionVault.OrderAlreadyPaid.selector, bytes32("order-1")));
        vault.spend(g, "", again, keySig);

        // A fresh grant does not get around it either.
        SessionVault.Grant memory other = _grant();
        other.expiresAt += 1;
        SessionVault.Spend memory s = _spend(other, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(other);
        keySig = _signSpend(s);
        vm.expectRevert(abi.encodeWithSelector(SessionVault.OrderAlreadyPaid.selector, bytes32("order-1")));
        vault.spend(other, ownerSig, s, keySig);
        assertEq(vault.balanceOf(owner), 9e6);
    }

    function test_SomeoneElsePayingTheSameOrderIdDoesNotBlockTheOwner() public {
        uint256 strangerPk = 0xBEEF;
        address stranger = vm.addr(strangerPk);
        _fund(stranger, 1e6);
        SessionVault.Grant memory theirs = _grant();
        theirs.owner = stranger;
        SessionVault.Spend memory s = _spend(theirs, "order-1", 1);
        vault.spend(theirs, _sign(strangerPk, vault.hashGrant(theirs)), s, _signSpend(s));

        _pay(_grant(), "order-1", 1e6);
        assertTrue(vault.isPaid(owner, payee, "order-1"));
    }

    function test_RevertWhen_OverPerSpendLimit() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6 + 1);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(abi.encodeWithSelector(SessionVault.OverSpendLimit.selector, 1e6, 1e6 + 1));
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_RevertWhen_OverTotalLimit() public {
        SessionVault.Grant memory g = _grant();
        _pay(g, "1", 1e6);
        _pay(g, "2", 1e6);
        _pay(g, "3", 9e5);
        SessionVault.Spend memory s = _spend(g, "4", 2e5);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(abi.encodeWithSelector(SessionVault.OverTotalLimit.selector, 1e5, 2e5));
        vault.spend(g, "", s, keySig);
    }

    function test_RevertWhen_BalanceIsTooLow() public {
        SessionVault.Grant memory g = _grant();
        vm.prank(owner);
        vault.withdraw(10e6);
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(abi.encodeWithSelector(SessionVault.InsufficientBalance.selector, 0, 1e6));
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_ExpiryIsInclusive() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        s.deadline = type(uint64).max;
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);

        vm.warp(g.expiresAt + 1);
        vm.expectRevert(SessionVault.GrantExpired.selector);
        vault.spend(g, ownerSig, s, keySig);

        vm.warp(g.expiresAt);
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_RevertWhen_SpendIsSubmittedTooLate() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.warp(s.deadline + 1);
        vm.expectRevert(SessionVault.SpendExpired.selector);
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_RevertWhen_PayeeIsOwnerOrZero() public {
        address[2] memory bad = [owner, address(0)];
        for (uint256 i; i < bad.length; ++i) {
            SessionVault.Grant memory g = _grant();
            g.payee = bad[i];
            SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
            bytes memory ownerSig = _signGrant(g);
            bytes memory keySig = _signSpend(s);
            vm.expectRevert(SessionVault.InvalidPayee.selector);
            vault.spend(g, ownerSig, s, keySig);
        }
    }

    /// Every field of the grant is covered by the owner's signature.
    function testFuzz_RevertWhen_GrantIsTampered(uint8 field, uint128 delta) public {
        SessionVault.Grant memory g = _grant();
        bytes memory ownerSig = _signGrant(g);
        delta = uint128(bound(delta, 1, 1e18));
        field = uint8(bound(field, 0, 4));
        if (field == 0) g.payee = address(uint160(g.payee) ^ uint160(delta));
        if (field == 1) g.maxPerSpend += delta;
        if (field == 2) g.maxTotal += delta;
        if (field == 3) g.expiresAt += uint64(delta);
        if (field == 4) g.key = vm.addr(0xBAD);

        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory keySig = _sign(field == 4 ? 0xBAD : keyPk, vault.hashSpend(s));
        vm.expectRevert(SessionVault.BadOwnerSignature.selector);
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_RevertWhen_SpendNamesAnotherGrant() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        s.grantId = bytes32(uint256(1));
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(SessionVault.GrantMismatch.selector);
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_SignaturesDoNotWorkOnAnotherVault() public {
        SessionVault.Grant memory g = _grant();
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        SessionVault second = new SessionVault(token);
        vm.expectRevert(SessionVault.BadOwnerSignature.selector);
        second.spend(g, ownerSig, s, keySig);
    }

    // ---------------------------------------------------------------- revoking

    function test_RevokeStopsAnOpenGrant() public {
        SessionVault.Grant memory g = _grant();
        _pay(g, "order-1", 1e6);
        vm.prank(owner);
        vault.revoke(g);

        SessionVault.Spend memory s = _spend(g, "order-2", 1e6);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(SessionVault.GrantIsRevoked.selector);
        vault.spend(g, "", s, keySig);
    }

    function test_RevokeStopsAGrantThatWasNeverUsed() public {
        SessionVault.Grant memory g = _grant();
        vm.prank(owner);
        vault.revoke(g);
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.expectRevert(SessionVault.GrantIsRevoked.selector);
        vault.spend(g, ownerSig, s, keySig);
    }

    function test_RevokeAllStopsOldGrantsAndAllowsNewOnes() public {
        SessionVault.Grant memory opened = _grant();
        _pay(opened, "order-1", 1e6);
        SessionVault.Grant memory unused = _grant();
        unused.expiresAt += 1;

        vm.prank(owner);
        vault.revokeAll();

        SessionVault.Grant[2] memory old = [opened, unused];
        for (uint256 i; i < old.length; ++i) {
            SessionVault.Spend memory s = _spend(old[i], "order-2", 1e6);
            bytes memory ownerSig = _signGrant(old[i]);
            bytes memory keySig = _signSpend(s);
            vm.expectRevert(SessionVault.GrantIsRevoked.selector);
            vault.spend(old[i], ownerSig, s, keySig);
        }
        _pay(_grant(), "order-2", 1e6);
        assertEq(vault.balanceOf(payee), 2e6);
    }

    function test_RevertWhen_StrangerRevokes() public {
        SessionVault.Grant memory g = _grant();
        vm.expectRevert(SessionVault.NotGrantOwner.selector);
        vm.prank(payee);
        vault.revoke(g);
    }

    // ---------------------------------------------------------------- smart accounts

    function test_ContractWalletCanGrant() public {
        ContractWallet wallet = new ContractWallet(owner);
        _fund(address(wallet), 5e6);
        SessionVault.Grant memory g = _grant();
        g.owner = address(wallet);
        SessionVault.Spend memory s = _spend(g, "order-1", 1e6);
        vault.spend(g, _signGrant(g), s, _signSpend(s));
        assertEq(vault.balanceOf(address(wallet)), 4e6);
    }

    // ---------------------------------------------------------------- properties

    function testFuzz_SpendRespectsEveryLimit(uint128 amount, uint128 perSpend, uint128 total, uint128 balance) public {
        balance = uint128(bound(balance, 1, 1e30));
        vm.prank(owner);
        vault.withdraw(10e6);
        _fund(owner, balance);

        SessionVault.Grant memory g = _grant();
        (g.maxPerSpend, g.maxTotal) = (perSpend, total);
        SessionVault.Spend memory s = _spend(g, "order-1", amount);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);

        bool allowed = amount > 0 && amount <= perSpend && amount <= total && amount <= balance;
        if (!allowed) vm.expectRevert();
        vault.spend(g, ownerSig, s, keySig);

        assertEq(vault.balanceOf(payee), allowed ? amount : 0);
        assertEq(vault.balanceOf(owner) + vault.balanceOf(payee), balance);
    }
}

contract ContractWallet is IERC1271 {
    address private immutable _signer;

    constructor(address signer) {
        _signer = signer;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == _signer ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

contract FeeToken is ERC20("Fee", "FEE") {
    constructor() {
        _mint(msg.sender, 1e18);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(to, address(0), value / 100);
    }
}
