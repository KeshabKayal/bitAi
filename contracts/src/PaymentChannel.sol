// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PaymentChannel
/// @notice Unidirectional ETH payment channels from users (payers) to one platform payee.
///
/// Flow:
///   1. A user opens a channel with a deposit and an expiry (`open`).
///   2. For every task, the user signs an EIP-712 voucher off-chain:
///        Voucher(bytes32 channelId, uint256 cumulativeAmount)
///      `cumulativeAmount` is the running total owed, so each new voucher supersedes the last.
///      No transaction (and no gas) per task.
///   3. The keeper submits the latest voucher in one transaction (`close`): the payee receives
///      exactly `cumulativeAmount`, the payer gets the rest of the deposit back.
///      The keeper may also checkpoint a voucher mid-channel (`claim`), which makes every
///      voucher at or below that amount stale.
///   4. If the channel is never closed, the payer can reclaim everything not yet claimed
///      once the channel has expired (`reclaim`).
///
/// Trust model: the keeper only chooses *which* payer-signed voucher to submit. It can never
/// move more than the payer signed for, never send funds anywhere but the immutable payee
/// (payment) and the payer (refund), and has no power after expiry beyond what was claimed.
contract PaymentChannel {
    // ---------------------------------------------------------------------
    // Types and storage
    // ---------------------------------------------------------------------

    struct Channel {
        address payer;
        uint64 expiresAt;
        bool closed;
        uint256 deposit;
        uint256 claimed; // cumulative amount already paid to the payee
    }

    address public immutable payee;
    address public immutable keeper;

    uint64 public constant MIN_DURATION = 10 minutes;
    uint64 public constant MAX_DURATION = 30 days;

    mapping(bytes32 => Channel) public channels;
    mapping(address => uint256) public openCount; // per-payer counter used to derive channel ids
    mapping(address => uint256) public pendingRefunds; // refunds that could not be pushed

    // EIP-712
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant VOUCHER_TYPEHASH = keccak256("Voucher(bytes32 channelId,uint256 cumulativeAmount)");
    bytes32 private constant NAME_HASH = keccak256("RogueCapitalPaymentChannel");
    bytes32 private constant VERSION_HASH = keccak256("1");
    uint256 private immutable _cachedChainId;
    bytes32 private immutable _cachedDomainSeparator;

    // secp256k1n / 2, for rejecting malleable signatures
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ---------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------

    event ChannelOpened(bytes32 indexed channelId, address indexed payer, uint256 deposit, uint64 expiresAt);
    event VoucherClaimed(bytes32 indexed channelId, uint256 cumulativeAmount, uint256 paid);
    event ChannelClosed(bytes32 indexed channelId, uint256 paidToPayee, uint256 refundedToPayer);
    event ChannelReclaimed(bytes32 indexed channelId, uint256 refundedToPayer);

    error ZeroAddress();
    error ZeroDeposit();
    error InvalidDuration();
    error NotKeeper();
    error NotPayer();
    error UnknownChannel();
    error ChannelIsClosed();
    error ChannelExpired();
    error ChannelNotExpired();
    error StaleVoucher();
    error Overspend();
    error BadSignature();
    error TransferFailed();
    error NothingToWithdraw();

    // ---------------------------------------------------------------------
    // Construction
    // ---------------------------------------------------------------------

    constructor(address payee_, address keeper_) {
        if (payee_ == address(0) || keeper_ == address(0)) revert ZeroAddress();
        payee = payee_;
        keeper = keeper_;
        _cachedChainId = block.chainid;
        _cachedDomainSeparator = _buildDomainSeparator();
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    // ---------------------------------------------------------------------
    // Payer actions
    // ---------------------------------------------------------------------

    /// @notice Open a channel funded with msg.value, expiring `duration` seconds from now.
    function open(uint64 duration) external payable returns (bytes32 channelId) {
        if (msg.value == 0) revert ZeroDeposit();
        if (duration < MIN_DURATION || duration > MAX_DURATION) revert InvalidDuration();

        channelId = keccak256(abi.encode(block.chainid, address(this), msg.sender, openCount[msg.sender]++));
        uint64 expiresAt = uint64(block.timestamp) + duration;
        channels[channelId] =
            Channel({payer: msg.sender, expiresAt: expiresAt, closed: false, deposit: msg.value, claimed: 0});

        emit ChannelOpened(channelId, msg.sender, msg.value, expiresAt);
    }

    /// @notice After expiry, the payer takes back everything that was not claimed by the payee.
    function reclaim(bytes32 channelId) external {
        Channel storage ch = _openChannel(channelId);
        if (msg.sender != ch.payer) revert NotPayer();
        if (block.timestamp < ch.expiresAt) revert ChannelNotExpired();

        ch.closed = true;
        uint256 refund = ch.deposit - ch.claimed;
        emit ChannelReclaimed(channelId, refund);
        _refund(ch.payer, refund);
    }

    /// @notice Withdraw a refund that could not be pushed when the channel closed.
    function withdrawRefund() external {
        uint256 amount = pendingRefunds[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        pendingRefunds[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------------
    // Keeper actions
    // ---------------------------------------------------------------------

    /// @notice Checkpoint a newer voucher mid-channel: pays the payee the difference.
    function claim(bytes32 channelId, uint256 cumulativeAmount, bytes calldata signature) external onlyKeeper {
        Channel storage ch = _openChannel(channelId);
        if (block.timestamp >= ch.expiresAt) revert ChannelExpired();
        if (cumulativeAmount <= ch.claimed) revert StaleVoucher();
        if (cumulativeAmount > ch.deposit) revert Overspend();
        _requirePayerSignature(ch.payer, channelId, cumulativeAmount, signature);

        uint256 payment = cumulativeAmount - ch.claimed;
        ch.claimed = cumulativeAmount;
        emit VoucherClaimed(channelId, cumulativeAmount, payment);
        _pay(payee, payment);
    }

    /// @notice Close with the latest voucher: pays the payee up to `cumulativeAmount` and
    ///         refunds the rest of the deposit to the payer.
    /// @dev A signature is only required when `cumulativeAmount` exceeds what was already
    ///      claimed. Closing at the already-claimed amount moves no new funds to the payee,
    ///      so the keeper can end a channel early only in the payer's favour.
    function close(bytes32 channelId, uint256 cumulativeAmount, bytes calldata signature) external onlyKeeper {
        Channel storage ch = _openChannel(channelId);
        if (block.timestamp >= ch.expiresAt) revert ChannelExpired();
        if (cumulativeAmount < ch.claimed) revert StaleVoucher();
        if (cumulativeAmount > ch.deposit) revert Overspend();
        if (cumulativeAmount > ch.claimed) {
            _requirePayerSignature(ch.payer, channelId, cumulativeAmount, signature);
        }

        uint256 payment = cumulativeAmount - ch.claimed;
        uint256 refund = ch.deposit - cumulativeAmount;
        ch.claimed = cumulativeAmount;
        ch.closed = true;

        emit ChannelClosed(channelId, payment, refund);
        if (payment > 0) _pay(payee, payment);
        _refund(ch.payer, refund);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _cachedChainId ? _cachedDomainSeparator : _buildDomainSeparator();
    }

    /// @notice The EIP-712 digest a payer signs for a voucher.
    function voucherDigest(bytes32 channelId, uint256 cumulativeAmount) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(VOUCHER_TYPEHASH, channelId, cumulativeAmount));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    // ---------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------

    function _openChannel(bytes32 channelId) private view returns (Channel storage ch) {
        ch = channels[channelId];
        if (ch.payer == address(0)) revert UnknownChannel();
        if (ch.closed) revert ChannelIsClosed();
    }

    function _requirePayerSignature(address payer, bytes32 channelId, uint256 cumulativeAmount, bytes calldata sig)
        private
        view
    {
        if (_recover(voucherDigest(channelId, cumulativeAmount), sig) != payer) revert BadSignature();
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(s) > HALF_ORDER) return address(0);
        if (v != 27 && v != 28) return address(0);
        signer = ecrecover(digest, v, r, s); // address(0) on failure
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// Payments go to the immutable payee; a failure reverts (the payee is trusted infrastructure).
    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// Refunds are pushed, but a payer contract that rejects ETH can't block the close:
    /// the amount is parked for `withdrawRefund` instead.
    function _refund(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount, gas: 30_000}("");
        if (!ok) pendingRefunds[to] += amount;
    }
}
