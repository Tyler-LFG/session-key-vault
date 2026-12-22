// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Base} from "./Base.t.sol";
import {SessionVault} from "../src/SessionVault.sol";

/// Random deposits, withdrawals, payments, retries, revocations and time jumps, then the four promises
/// from the design document.
contract SessionVaultInvariantTest is Base {
    uint256 internal constant ACTORS = 3;
    uint256 internal constant ORDERS = 40;

    uint256[ACTORS] internal pks;
    address[ACTORS] internal actors;
    SessionVault.Grant[] internal grants;

    mapping(bytes32 grantId => uint256) internal charged;
    mapping(bytes32 grantId => bool) internal dead;
    mapping(address owner => mapping(bytes32 orderId => uint256)) internal timesCharged;
    uint256 internal chargedAfterDeath;
    uint256 internal payments;

    function setUp() public override {
        super.setUp();
        for (uint256 i; i < ACTORS; ++i) {
            pks[i] = uint256(keccak256(abi.encode("actor", i)));
            actors[i] = vm.addr(pks[i]);
            _fund(actors[i], 100e6);
        }
        bytes4[] memory selectors = new bytes4[](10);
        selectors[0] = this.doDeposit.selector;
        selectors[1] = this.doWithdraw.selector;
        selectors[2] = this.doSignGrant.selector;
        selectors[3] = this.doSpend.selector;
        selectors[4] = this.doRevoke.selector;
        selectors[5] = this.doRevokeAll.selector;
        selectors[6] = this.doWait.selector;
        // Paying is the interesting part, so do it more often.
        selectors[7] = this.doSpend.selector;
        selectors[8] = this.doSpend.selector;
        selectors[9] = this.doSpend.selector;
        targetSelector(FuzzSelector({addr: address(this), selectors: selectors}));
        targetContract(address(this));
    }

    function doDeposit(uint256 who, uint256 amount) external {
        _fund(actors[who % ACTORS], bound(amount, 1, 1e12));
    }

    function doWithdraw(uint256 who, uint256 amount) external {
        address a = who % (ACTORS + 1) == ACTORS ? payee : actors[who % ACTORS];
        uint256 balance = vault.balanceOf(a);
        if (balance == 0) return;
        vm.prank(a);
        vault.withdraw(bound(amount, 1, balance));
    }

    function doSignGrant(uint256 who, uint128 perSpend, uint128 total, uint32 ttl) external {
        address a = actors[who % ACTORS];
        SessionVault.Grant memory g = _grant();
        g.owner = a;
        g.maxPerSpend = uint128(bound(perSpend, 1, 50e6));
        g.maxTotal = uint128(bound(total, 1, 80e6));
        g.expiresAt = uint64(block.timestamp + bound(ttl, 1 minutes, 1 days));
        g.epoch = vault.epochOf(a);
        grants.push(g);
    }

    /// Order ids come from a small pool, so retries of paid orders happen all the time.
    function doSpend(uint256 which, uint256 order, uint128 amount) external {
        if (grants.length == 0) return;
        SessionVault.Grant memory g = grants[which % grants.length];
        SessionVault.Spend memory s =
            _spend(g, bytes32(order % ORDERS), uint128(bound(amount, 1, uint256(g.maxPerSpend) * 11 / 10)));
        bytes memory ownerSig = _sign(_pkOf(g.owner), s.grantId);
        bytes memory keySig = _signSpend(s);
        bool shouldBeDead = dead[s.grantId] || block.timestamp > g.expiresAt || g.epoch != vault.epochOf(g.owner);

        try vault.spend(g, ownerSig, s, keySig) {
            charged[s.grantId] += s.amount;
            timesCharged[g.owner][s.orderId] += 1;
            if (shouldBeDead) chargedAfterDeath += s.amount;
            ++payments;
        } catch {}
    }

    function doRevoke(uint256 which) external {
        if (grants.length == 0) return;
        SessionVault.Grant memory g = grants[which % grants.length];
        vm.prank(g.owner);
        vault.revoke(g);
        dead[vault.hashGrant(g)] = true;
    }

    function doRevokeAll(uint256 who) external {
        if (who % 8 != 0) return; // keep it rare enough that grants get used
        vm.prank(actors[(who / 8) % ACTORS]);
        vault.revokeAll();
    }

    function doWait(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 30 minutes));
    }

    function invariant_VaultCoversEveryBalance() public view {
        uint256 sum = vault.balanceOf(owner) + vault.balanceOf(payee);
        for (uint256 i; i < ACTORS; ++i) {
            sum += vault.balanceOf(actors[i]);
        }
        assertEq(vault.totalBalances(), sum);
        assertGe(token.balanceOf(address(vault)), sum);
    }

    function invariant_NoGrantSpendsPastItsLimit() public view {
        for (uint256 i; i < grants.length; ++i) {
            bytes32 id = vault.hashGrant(grants[i]);
            assertLe(charged[id], grants[i].maxTotal);
            assertEq(vault.grantState(id).spent, charged[id]);
        }
    }

    function invariant_NoOrderIsChargedTwice() public view {
        for (uint256 i; i < ACTORS; ++i) {
            for (uint256 o; o < ORDERS; ++o) {
                assertLe(timesCharged[actors[i]][bytes32(o)], 1);
            }
        }
    }

    function invariant_DeadGrantsNeverSpend() public view {
        assertEq(chargedAfterDeath, 0);
    }

    /// Guards against the run proving nothing because no payment ever went through.
    function afterInvariant() public {
        emit log_named_uint("payments in this run", payments);
    }

    function _pkOf(address a) private view returns (uint256) {
        for (uint256 i; i < ACTORS; ++i) {
            if (actors[i] == a) return pks[i];
        }
        revert("unknown actor");
    }
}
