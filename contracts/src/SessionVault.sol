// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title SessionVault
/// @notice Holds user balances in one ERC-20 and lets a limited, temporary key spend from them.
///
/// The owner signs a `Grant` once, off-chain. It names a session key, the only account that key can pay,
/// a cap per payment, a cap in total and an expiry. The session key then signs a `Spend` per payment, and
/// anyone may submit it. Money only moves between balances inside the vault, so the payee withdraws like
/// everyone else.
///
/// There is no admin, no upgrade path and no pause: nobody can move or freeze another account's balance.
/// The token must be a plain ERC-20. Tokens that rebase or charge a transfer fee are not supported.
contract SessionVault is EIP712 {
    using SafeERC20 for IERC20;

    struct Grant {
        address owner;
        address key;
        address payee;
        uint128 maxPerSpend;
        uint128 maxTotal;
        uint64 expiresAt;
        uint64 epoch;
    }

    struct Spend {
        bytes32 grantId;
        bytes32 orderId;
        uint128 amount;
        uint64 deadline;
    }

    /// @dev `opened` means the owner's signature has been checked, so later spends can skip it.
    struct GrantState {
        uint128 spent;
        bool opened;
        bool revoked;
    }

    bytes32 public constant GRANT_TYPEHASH = keccak256(
        "Grant(address owner,address key,address payee,uint128 maxPerSpend,uint128 maxTotal,uint64 expiresAt,uint64 epoch)"
    );
    bytes32 public constant SPEND_TYPEHASH =
        keccak256("Spend(bytes32 grantId,bytes32 orderId,uint128 amount,uint64 deadline)");

    IERC20 public immutable token;

    /// @notice Sum of every balance. The vault always holds at least this many tokens.
    uint256 public totalBalances;
    mapping(address account => uint256) public balanceOf;
    /// @notice Only grants signed for the owner's current epoch are valid.
    mapping(address owner => uint64) public epochOf;
    mapping(bytes32 grantId => GrantState) private _grants;
    mapping(bytes32 paymentId => bool) private _paid;

    event Deposited(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);
    event GrantOpened(bytes32 indexed grantId, address indexed owner, address indexed payee, address key);
    event GrantRevoked(bytes32 indexed grantId, address indexed owner);
    event AllGrantsRevoked(address indexed owner, uint64 newEpoch);
    event Spent(bytes32 indexed grantId, address indexed owner, address indexed payee, bytes32 orderId, uint256 amount);

    error ZeroAmount();
    error UnsupportedToken();
    error InsufficientBalance(uint256 available, uint256 needed);
    error InvalidPayee();
    error NotGrantOwner();
    error GrantMismatch();
    error GrantExpired();
    error GrantIsRevoked();
    error SpendExpired();
    error OverSpendLimit(uint256 limit, uint256 amount);
    error OverTotalLimit(uint256 remaining, uint256 amount);
    error OrderAlreadyPaid(bytes32 orderId);
    error BadOwnerSignature();
    error BadKeySignature();

    constructor(IERC20 token_) EIP712("SessionVault", "1") {
        token = token_;
    }

    // ------------------------------------------------------------------ money in and out

    function deposit(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();

        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert UnsupportedToken();

        balanceOf[msg.sender] += amount;
        totalBalances += amount;
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _debit(msg.sender, amount);
        totalBalances -= amount;
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ------------------------------------------------------------------ session keys

    /// @notice Pay `s.orderId` from the owner's balance. Anyone may submit this.
    /// @param ownerSignature Checked only the first time a grant is used, and ignored afterwards.
    /// @dev An order is charged at most once per owner and payee, whichever grant is used. Retrying is safe.
    function spend(Grant calldata g, bytes calldata ownerSignature, Spend calldata s, bytes calldata keySignature)
        external
    {
        bytes32 grantId = hashGrant(g);
        if (s.grantId != grantId) revert GrantMismatch();
        if (g.payee == address(0) || g.payee == g.owner) revert InvalidPayee();
        if (block.timestamp > g.expiresAt) revert GrantExpired();
        if (block.timestamp > s.deadline) revert SpendExpired();
        if (s.amount == 0) revert ZeroAmount();
        if (s.amount > g.maxPerSpend) revert OverSpendLimit(g.maxPerSpend, s.amount);

        GrantState storage state = _grants[grantId];
        if (state.revoked || g.epoch != epochOf[g.owner]) revert GrantIsRevoked();

        uint128 spent = state.spent;
        if (s.amount > g.maxTotal - spent) revert OverTotalLimit(g.maxTotal - spent, s.amount);

        bytes32 paymentId = _paymentId(g.owner, g.payee, s.orderId);
        if (_paid[paymentId]) revert OrderAlreadyPaid(s.orderId);

        if (!state.opened) {
            if (!SignatureChecker.isValidSignatureNow(g.owner, _hashTypedDataV4(grantId), ownerSignature)) {
                revert BadOwnerSignature();
            }
            state.opened = true;
            emit GrantOpened(grantId, g.owner, g.payee, g.key);
        }

        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(_hashTypedDataV4(hashSpend(s)), keySignature);
        if (err != ECDSA.RecoverError.NoError || signer != g.key) revert BadKeySignature();

        _paid[paymentId] = true;
        state.spent = spent + s.amount;
        _debit(g.owner, s.amount);
        balanceOf[g.payee] += s.amount;
        emit Spent(grantId, g.owner, g.payee, s.orderId, s.amount);
    }

    /// @notice Cancel one grant, including one that was signed but never used.
    function revoke(Grant calldata g) external {
        if (msg.sender != g.owner) revert NotGrantOwner();
        bytes32 grantId = hashGrant(g);
        _grants[grantId].revoked = true;
        emit GrantRevoked(grantId, msg.sender);
    }

    /// @notice Cancel every grant the caller has ever signed, even ones they no longer have a copy of.
    function revokeAll() external {
        uint64 newEpoch = ++epochOf[msg.sender];
        emit AllGrantsRevoked(msg.sender, newEpoch);
    }

    // ------------------------------------------------------------------ views

    function grantState(bytes32 grantId) external view returns (GrantState memory) {
        return _grants[grantId];
    }

    function isPaid(address owner, address payee, bytes32 orderId) external view returns (bool) {
        return _paid[_paymentId(owner, payee, orderId)];
    }

    /// @notice The EIP-712 struct hash of a grant, which is also its id.
    function hashGrant(Grant calldata g) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(GRANT_TYPEHASH, g.owner, g.key, g.payee, g.maxPerSpend, g.maxTotal, g.expiresAt, g.epoch)
            );
    }

    function hashSpend(Spend calldata s) public pure returns (bytes32) {
        return keccak256(abi.encode(SPEND_TYPEHASH, s.grantId, s.orderId, s.amount, s.deadline));
    }

    // ------------------------------------------------------------------ internals

    function _debit(address account, uint256 amount) private {
        uint256 available = balanceOf[account];
        if (amount > available) revert InsufficientBalance(available, amount);
        unchecked {
            balanceOf[account] = available - amount;
        }
    }

    function _paymentId(address owner, address payee, bytes32 orderId) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, payee, orderId));
    }
}
