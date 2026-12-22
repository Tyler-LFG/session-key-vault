// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SessionVault} from "../src/SessionVault.sol";
import {TestUSDC} from "../src/dev/TestUSDC.sol";

abstract contract Base is Test {
    SessionVault internal vault;
    TestUSDC internal token;

    uint256 internal ownerPk = 0xA11CE;
    uint256 internal keyPk = 0x5E55;
    address internal owner = vm.addr(ownerPk);
    address internal key = vm.addr(keyPk);
    address internal payee = makeAddr("payee");
    address internal relayer = makeAddr("relayer");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        token = new TestUSDC();
        vault = new SessionVault(token);
        _fund(owner, 10e6);
    }

    function _fund(address account, uint256 amount) internal {
        token.mint(account, amount);
        vm.startPrank(account);
        token.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _grant() internal view returns (SessionVault.Grant memory) {
        return SessionVault.Grant({
            owner: owner,
            key: key,
            payee: payee,
            maxPerSpend: 1e6,
            maxTotal: 3e6,
            expiresAt: uint64(block.timestamp + 1 hours),
            epoch: vault.epochOf(owner)
        });
    }

    function _spend(SessionVault.Grant memory g, bytes32 orderId, uint128 amount)
        internal
        view
        returns (SessionVault.Spend memory)
    {
        return SessionVault.Spend({
            grantId: vault.hashGrant(g), orderId: orderId, amount: amount, deadline: uint64(block.timestamp + 5 minutes)
        });
    }

    function _sign(uint256 pk, bytes32 structHash) internal view returns (bytes memory) {
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, MessageHashUtils.toTypedDataHash(domain, structHash));
        return abi.encodePacked(r, s, v);
    }

    function _signGrant(SessionVault.Grant memory g) internal view returns (bytes memory) {
        return _sign(ownerPk, vault.hashGrant(g));
    }

    function _signSpend(SessionVault.Spend memory s) internal view returns (bytes memory) {
        return _sign(keyPk, vault.hashSpend(s));
    }

    /// Signs and submits a payment the way the relayer would.
    function _pay(SessionVault.Grant memory g, bytes32 orderId, uint128 amount) internal {
        SessionVault.Spend memory s = _spend(g, orderId, amount);
        bytes memory ownerSig = _signGrant(g);
        bytes memory keySig = _signSpend(s);
        vm.prank(relayer);
        vault.spend(g, ownerSig, s, keySig);
    }
}
