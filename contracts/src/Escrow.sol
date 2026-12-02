// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

interface IERC3009 is IERC20 {
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @notice PvP blackjack USDC escrow with FIFO tier queues, direct pairing, and settlement.
contract Escrow is Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_DENOM = 1000;
    uint256 public constant REFUND_WINDOW = 10 minutes;

    uint256 public constant TIER_1 = 1_000_000;
    uint256 public constant TIER_5 = 5_000_000;
    uint256 public constant TIER_10 = 10_000_000;
    uint256 public constant TIER_20 = 20_000_000;
    uint256 public constant TIER_50 = 50_000_000;
    uint256 public constant TIER_100 = 100_000_000;
    uint256 public constant TIER_1000 = 1_000_000_000;
    uint256 public constant TIER_5000 = 5_000_000_000;
    uint256 public constant TIER_10000 = 10_000_000_000;

    uint8 public constant ACTION_STAND = 0;
    uint8 public constant ACTION_HIT = 1;
    uint8 public constant RESULT_NEWER = 0;
    uint8 public constant RESULT_OLDER = 1;
    uint8 public constant RESULT_PUSH = 2;
    bytes32 public constant ACTION_DOMAIN = bytes32("freebj.pvp.action.v1");
    uint256 private constant _SHOE_SIZE = 312;

    enum TicketStatus {
        None,
        Queued,
        Paired,
        Cancelled
    }

    enum MatchStatus {
        None,
        Paired,
        Settled,
        Refunded
    }

    struct Ticket {
        address wallet;
        TicketStatus status;
        bool isDirect;
        uint64 queueIndex;
        address invitedOpponent;
        uint64 prev;
        uint64 next;
        uint64 matchId;
        uint64 tier;
        bytes32 commit;
    }

    struct Match {
        address walletNewer;
        uint64 ticketNewer;
        MatchStatus status;
        bool isDirect;
        address walletOlder;
        uint64 ticketOlder;
        uint64 tier;
        uint64 pairedAt;
    }

    struct TierQueue {
        uint64 head;
        uint64 tail;
        uint64 nextQueueIndex;
    }

    struct Action {
        uint8 seat;
        uint8 kind;
        bytes sig;
    }

    struct HandAcc {
        uint8 total;
        uint8 acesAsEleven;
        bool natural;
    }

    struct ReplayState {
        uint64 matchId;
        address walletNewer;
        address walletOlder;
        bool verifySigs;
        uint16[312] shoe;
        uint256 shoeRemaining;
        uint16[312] visible;
        uint256 visibleLen;
        uint16[312] draw;
        uint256 drawLen;
        HandAcc seat0;
        HandAcc seat1;
        HandAcc dealer;
        uint8 seatToAct;
    }

    IERC20 public immutable usdc;
    address public immutable feeRecipient;

    uint64 public nextTicketId = 1;
    uint64 public nextMatchId = 1;

    mapping(uint64 => Ticket) public tickets;
    mapping(uint64 => Match) public matches;
    mapping(uint256 => TierQueue) public tierQueues;
    mapping(address => uint256) public claimable;

    event Queued(
        uint64 indexed ticketId,
        address indexed wallet,
        uint256 tier,
        bytes32 commit,
        uint64 queueIndex
    );
    event DirectCreated(
        uint64 indexed ticketId,
        address indexed creator,
        address indexed opponent,
        uint256 tier,
        bytes32 commit
    );
    event DirectJoined(
        uint64 indexed matchId,
        uint64 indexed creatorTicketId,
        uint64 indexed joinerTicketId,
        address joiner,
        bytes32 joinerCommit
    );
    event Cancelled(uint64 indexed ticketId, address indexed wallet, uint256 tier);
    event Paired(
        uint64 indexed matchId,
        uint64 indexed ticketNewer,
        uint64 indexed ticketOlder,
        uint256 tier,
        uint64 refundAfter
    );
    event Settled(uint64 indexed matchId, uint8 result, uint256 fee);
    event Refunded(uint64 indexed matchId, address walletNewer, address walletOlder, uint256 tier);
    event Claimed(address indexed wallet, uint256 amount);

    error ZeroAddress();
    error InvalidTier();
    error BadCommit();
    error SamePlayer();
    error TicketNotQueued();
    error NotTicketOwner();
    error NotDirectTicket();
    error NotInvitedOpponent();
    error NotEnoughTickets();
    error MatchNotPaired();
    error TooEarly();
    error NothingToClaim();
    error BadReveal();
    error BadActionSig();
    error ActionOrder();
    error ShoeExhausted();

    constructor(address usdc_, address feeRecipient_, address owner_)
        Ownable(owner_ == address(0) ? address(1) : owner_)
    {
        if (usdc_ == address(0) || feeRecipient_ == address(0) || owner_ == address(0)) {
            revert ZeroAddress();
        }
        usdc = IERC20(usdc_);
        feeRecipient = feeRecipient_;
    }

    function isValidTier(uint256 tier) public pure returns (bool) {
        return tier == TIER_1 || tier == TIER_5 || tier == TIER_10 || tier == TIER_20
            || tier == TIER_50 || tier == TIER_100 || tier == TIER_1000 || tier == TIER_5000
            || tier == TIER_10000;
    }

    function join(uint256 tier, bytes32 commit)
        external
        whenNotPaused
        nonReentrant
        returns (uint64 ticketId)
    {
        ticketId = _enqueue(tier, msg.sender, commit);
        usdc.safeTransferFrom(msg.sender, address(this), tier);
    }

    function joinWithAuthorization(
        uint256 tier,
        bytes32 commit,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external whenNotPaused nonReentrant returns (uint64 ticketId) {
        ticketId = _enqueue(tier, msg.sender, commit);
        IERC3009(address(usdc))
            .transferWithAuthorization(
                msg.sender, address(this), tier, validAfter, validBefore, nonce, v, r, s
            );
    }

    function createDirect(uint256 tier, bytes32 commit, address opponent)
        external
        whenNotPaused
        nonReentrant
        returns (uint64 ticketId)
    {
        ticketId = _createDirect(tier, msg.sender, commit, opponent);
        usdc.safeTransferFrom(msg.sender, address(this), tier);
    }

    function createDirectWithAuthorization(
        uint256 tier,
        bytes32 commit,
        address opponent,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external whenNotPaused nonReentrant returns (uint64 ticketId) {
        ticketId = _createDirect(tier, msg.sender, commit, opponent);
        IERC3009(address(usdc))
            .transferWithAuthorization(
                msg.sender, address(this), tier, validAfter, validBefore, nonce, v, r, s
            );
    }

    function joinDirect(uint64 creatorTicketId, bytes32 commit)
        external
        whenNotPaused
        nonReentrant
        returns (uint64 matchId)
    {
        uint256 tier;
        (matchId, tier) = _joinDirect(creatorTicketId, msg.sender, commit);
        usdc.safeTransferFrom(msg.sender, address(this), tier);
    }

    function joinDirectWithAuthorization(
        uint64 creatorTicketId,
        bytes32 commit,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external whenNotPaused nonReentrant returns (uint64 matchId) {
        uint256 tier;
        (matchId, tier) = _joinDirect(creatorTicketId, msg.sender, commit);
        IERC3009(address(usdc))
            .transferWithAuthorization(
                msg.sender, address(this), tier, validAfter, validBefore, nonce, v, r, s
            );
    }

    function cancel(uint64 ticketId) external nonReentrant {
        Ticket storage t = tickets[ticketId];
        if (t.status != TicketStatus.Queued) revert TicketNotQueued();
        if (msg.sender != t.wallet) revert NotTicketOwner();

        t.status = TicketStatus.Cancelled;
        uint256 tier = uint256(t.tier);

        if (!t.isDirect) {
            TierQueue storage q = tierQueues[tier];
            uint64 prevId = t.prev;
            uint64 nextId = t.next;

            if (prevId != 0) {
                tickets[prevId].next = nextId;
            } else {
                q.head = nextId;
            }

            if (nextId != 0) {
                tickets[nextId].prev = prevId;
            } else {
                q.tail = prevId;
            }

            t.prev = 0;
            t.next = 0;
        }

        claimable[t.wallet] += tier;
        emit Cancelled(ticketId, t.wallet, tier);
    }

    function lockPair(uint256 tier) external nonReentrant returns (uint64 matchId) {
        if (!isValidTier(tier)) revert InvalidTier();

        TierQueue storage q = tierQueues[tier];
        uint64 olderId = q.head;
        if (olderId == 0) revert NotEnoughTickets();

        uint64 newerId = tickets[olderId].next;
        if (newerId == 0) revert NotEnoughTickets();

        Ticket storage older = tickets[olderId];
        Ticket storage newer = tickets[newerId];
        if (older.status != TicketStatus.Queued || newer.status != TicketStatus.Queued) {
            revert TicketNotQueued();
        }

        uint64 afterNewer = newer.next;
        q.head = afterNewer;
        if (afterNewer != 0) {
            tickets[afterNewer].prev = 0;
        } else {
            q.tail = 0;
        }

        older.prev = 0;
        older.next = 0;
        newer.prev = 0;
        newer.next = 0;

        uint64 refundAfter;
        (matchId, refundAfter) = _createMatch(newerId, olderId, uint64(tier), false);
        emit Paired(matchId, newerId, olderId, tier, refundAfter);
    }

    function settle(
        uint64 matchId,
        bytes calldata sigNewer,
        bytes calldata sigOlder,
        Action[] calldata actions
    ) external nonReentrant {
        Match storage m = matches[matchId];
        if (m.status != MatchStatus.Paired) revert MatchNotPaired();

        _verifyReveals(m, sigNewer, sigOlder);

        (uint8 result,) =
            _replayMatch(matchId, sigNewer, sigOlder, actions, m.walletNewer, m.walletOlder, true);

        _finalizeSettlement(m, matchId, result);
    }

    function refundMatch(uint64 matchId) external nonReentrant {
        Match storage m = matches[matchId];
        if (m.status != MatchStatus.Paired) revert MatchNotPaired();
        if (block.timestamp <= uint256(m.pairedAt) + REFUND_WINDOW) revert TooEarly();

        m.status = MatchStatus.Refunded;
        uint256 tier = uint256(m.tier);
        claimable[m.walletNewer] += tier;
        claimable[m.walletOlder] += tier;

        emit Refunded(matchId, m.walletNewer, m.walletOlder, tier);
    }

    function claim() external nonReentrant {
        uint256 amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimable[msg.sender] = 0;
        usdc.safeTransfer(msg.sender, amount);

        emit Claimed(msg.sender, amount);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function _enqueue(uint256 tier, address wallet, bytes32 commit)
        internal
        returns (uint64 ticketId)
    {
        if (!isValidTier(tier)) revert InvalidTier();
        if (commit == bytes32(0)) revert BadCommit();

        ticketId = nextTicketId++;
        TierQueue storage q = tierQueues[tier];
        uint64 qIdx = ++q.nextQueueIndex;
        uint64 prevTail = q.tail;

        if (prevTail == 0) {
            q.head = ticketId;
            q.tail = ticketId;
        } else {
            tickets[prevTail].next = ticketId;
            q.tail = ticketId;
        }

        tickets[ticketId] = Ticket({
            wallet: wallet,
            status: TicketStatus.Queued,
            isDirect: false,
            queueIndex: qIdx,
            invitedOpponent: address(0),
            prev: prevTail,
            next: 0,
            matchId: 0,
            tier: uint64(tier),
            commit: commit
        });

        emit Queued(ticketId, wallet, tier, commit, qIdx);
    }

    function _createDirect(uint256 tier, address creator, bytes32 commit, address opponent)
        internal
        returns (uint64 ticketId)
    {
        if (!isValidTier(tier)) revert InvalidTier();
        if (commit == bytes32(0)) revert BadCommit();
        if (opponent == address(0)) revert ZeroAddress();
        if (opponent == creator) revert SamePlayer();

        ticketId = nextTicketId++;
        tickets[ticketId] = Ticket({
            wallet: creator,
            status: TicketStatus.Queued,
            isDirect: true,
            queueIndex: 0,
            invitedOpponent: opponent,
            prev: 0,
            next: 0,
            matchId: 0,
            tier: uint64(tier),
            commit: commit
        });

        emit DirectCreated(ticketId, creator, opponent, tier, commit);
    }

    function _joinDirect(uint64 creatorTicketId, address joiner, bytes32 commit)
        internal
        returns (uint64 matchId, uint256 tier)
    {
        Ticket storage creatorTicket = tickets[creatorTicketId];
        if (creatorTicket.status != TicketStatus.Queued) revert TicketNotQueued();
        if (!creatorTicket.isDirect) revert NotDirectTicket();
        if (joiner != creatorTicket.invitedOpponent) revert NotInvitedOpponent();
        if (joiner == creatorTicket.wallet) revert SamePlayer();
        if (commit == bytes32(0)) revert BadCommit();

        uint64 tier64 = creatorTicket.tier;
        tier = uint256(tier64);

        uint64 joinerTicketId = nextTicketId++;
        tickets[joinerTicketId] = Ticket({
            wallet: joiner,
            status: TicketStatus.Queued,
            isDirect: true,
            queueIndex: 0,
            invitedOpponent: address(0),
            prev: 0,
            next: 0,
            matchId: 0,
            tier: tier64,
            commit: commit
        });

        uint64 refundAfter;
        (matchId, refundAfter) = _createMatch(joinerTicketId, creatorTicketId, tier64, true);
        emit DirectJoined(matchId, creatorTicketId, joinerTicketId, joiner, commit);
        emit Paired(matchId, joinerTicketId, creatorTicketId, tier, refundAfter);
    }

    function _createMatch(uint64 ticketNewer, uint64 ticketOlder, uint64 tier, bool isDirect)
        internal
        returns (uint64 matchId, uint64 refundAfter)
    {
        matchId = nextMatchId++;
        uint64 pairedAt = uint64(block.timestamp);
        refundAfter = uint64(block.timestamp + REFUND_WINDOW);

        Ticket storage newer = tickets[ticketNewer];
        Ticket storage older = tickets[ticketOlder];
        newer.status = TicketStatus.Paired;
        newer.matchId = matchId;
        older.status = TicketStatus.Paired;
        older.matchId = matchId;

        matches[matchId] = Match({
            walletNewer: newer.wallet,
            ticketNewer: ticketNewer,
            status: MatchStatus.Paired,
            isDirect: isDirect,
            walletOlder: older.wallet,
            ticketOlder: ticketOlder,
            tier: tier,
            pairedAt: pairedAt
        });
    }

    function _verifyReveals(Match storage m, bytes calldata sigNewer, bytes calldata sigOlder)
        internal
        view
    {
        _verifyRevealSig(m.ticketNewer, m.walletNewer, sigNewer);
        _verifyRevealSig(m.ticketOlder, m.walletOlder, sigOlder);
    }

    function _verifyRevealSig(uint64 ticketId, address expectedWallet, bytes calldata sig)
        internal
        view
    {
        if (sig.length != 65) revert BadReveal();
        if (keccak256(sig) != tickets[ticketId].commit) revert BadReveal();

        string memory message = string.concat(
            "freebj:pvp:seed:",
            Strings.toString(block.chainid),
            ":",
            Strings.toHexString(address(this)),
            ":",
            Strings.toString(uint256(ticketId))
        );
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(bytes(message));
        if (!SignatureChecker.isValidSignatureNow(expectedWallet, digest, sig)) {
            revert BadReveal();
        }
    }

    function _finalizeSettlement(Match storage m, uint64 matchId, uint8 result) internal {
        m.status = MatchStatus.Settled;

        uint256 tier = uint256(m.tier);
        uint256 fee = 0;

        if (result == RESULT_PUSH) {
            claimable[m.walletNewer] += tier;
            claimable[m.walletOlder] += tier;
        } else {
            uint256 pot = tier * 2;
            fee = pot / FEE_DENOM;
            address winner = result == RESULT_NEWER ? m.walletNewer : m.walletOlder;
            claimable[winner] += pot - fee;
            claimable[feeRecipient] += fee;
        }

        emit Settled(matchId, result, fee);
    }

    function _replayMatch(
        uint64 matchId,
        bytes memory sigNewer,
        bytes memory sigOlder,
        Action[] memory actions,
        address walletNewer,
        address walletOlder,
        bool verifySigs
    ) internal view returns (uint8 result, uint16[] memory draw) {
        ReplayState memory st;
        st.matchId = matchId;
        st.walletNewer = walletNewer;
        st.walletOlder = walletOlder;
        st.verifySigs = verifySigs;

        _initShoe(st, matchId, sigNewer, sigOlder);
        _dealInitial(st);

        if (st.dealer.natural) {
            if (actions.length != 0) revert ActionOrder();
            uint8 rank0 = st.seat0.natural ? 1 : 0;
            uint8 rank1 = st.seat1.natural ? 1 : 0;
            result = _compareRanks(rank0, rank1);
        } else {
            st.seatToAct = 0;
            uint256 len = actions.length;
            for (uint256 i = 0; i < len; i++) {
                _applyAction(st, uint32(i), actions[i]);
            }
            if (st.seatToAct != 2) revert ActionOrder();

            while (st.dealer.total < 17) {
                uint16 cardId = _popCard(st);
                _recordDraw(st, cardId);
                _addCard(st.dealer, cardId);
            }

            uint8 rank0 = _scoreSeat(st.seat0, st.dealer);
            uint8 rank1 = _scoreSeat(st.seat1, st.dealer);
            result = _compareRanks(rank0, rank1);
        }

        draw = new uint16[](st.drawLen);
        for (uint256 i = 0; i < st.drawLen; i++) {
            draw[i] = st.draw[i];
        }
    }

    function _initShoe(
        ReplayState memory st,
        uint64 matchId,
        bytes memory sigNewer,
        bytes memory sigOlder
    ) internal pure {
        if (sigNewer.length != 65 || sigOlder.length != 65) {
            revert BadReveal();
        }

        for (uint256 i = 0; i < _SHOE_SIZE; i++) {
            st.shoe[i] = uint16(i);
        }
        st.shoeRemaining = _SHOE_SIZE;

        bytes32 cursor = keccak256(abi.encodePacked(sigNewer, sigOlder, uint256(matchId)));
        for (uint256 index = _SHOE_SIZE - 1; index > 0; index--) {
            uint256 swap = uint256(cursor) % (index + 1);
            uint16 tmp = st.shoe[index];
            st.shoe[index] = st.shoe[swap];
            st.shoe[swap] = tmp;

            assembly {
                mstore(0x00, cursor)
                cursor := keccak256(0x00, 0x20)
            }
        }
    }

    function _dealInitial(ReplayState memory st) internal pure {
        uint16 s0c1 = _popCard(st);
        uint16 s1c1 = _popCard(st);
        uint16 dUp = _popCard(st);
        uint16 s0c2 = _popCard(st);
        uint16 s1c2 = _popCard(st);
        uint16 dHole = _popCard(st);

        _recordDraw(st, s0c1);
        _recordDraw(st, s1c1);
        _recordDraw(st, dUp);
        _recordDraw(st, s0c2);
        _recordDraw(st, s1c2);
        _recordDraw(st, dHole);

        st.visible[0] = s0c1;
        st.visible[1] = s1c1;
        st.visible[2] = dUp;
        st.visible[3] = s0c2;
        st.visible[4] = s1c2;
        st.visibleLen = 5;

        _addCard(st.seat0, s0c1);
        _addCard(st.seat0, s0c2);
        st.seat0.natural = (st.seat0.total == 21);

        _addCard(st.seat1, s1c1);
        _addCard(st.seat1, s1c2);
        st.seat1.natural = (st.seat1.total == 21);

        _addCard(st.dealer, dUp);
        _addCard(st.dealer, dHole);
        st.dealer.natural = (st.dealer.total == 21);
    }

    function _popCard(ReplayState memory st) internal pure returns (uint16 cardId) {
        if (st.shoeRemaining == 0) revert ShoeExhausted();
        uint256 nextIdx = st.shoeRemaining - 1;
        st.shoeRemaining = nextIdx;
        cardId = st.shoe[nextIdx];
    }

    function _recordDraw(ReplayState memory st, uint16 cardId) internal pure {
        if (st.drawLen >= _SHOE_SIZE) revert ShoeExhausted();
        st.draw[st.drawLen] = cardId;
        st.drawLen += 1;
    }

    function _applyAction(ReplayState memory st, uint32 nonce, Action memory act) internal view {
        if (st.seatToAct > 1) revert ActionOrder();
        if (act.seat != st.seatToAct) revert ActionOrder();
        if (act.kind > ACTION_HIT) revert ActionOrder();

        HandAcc memory activeHand = st.seatToAct == 0 ? st.seat0 : st.seat1;
        if (act.kind == ACTION_HIT && activeHand.total >= 21) revert ActionOrder();

        if (st.verifySigs) {
            _verifyActionSig(st, nonce, act);
        }

        if (act.kind == ACTION_HIT) {
            uint16 cardId = _popCard(st);
            _recordDraw(st, cardId);
            st.visible[st.visibleLen] = cardId;
            st.visibleLen += 1;
            _addCard(activeHand, cardId);

            if (activeHand.total > 21) {
                st.seatToAct = st.seatToAct == 0 ? 1 : 2;
            }
        } else {
            st.seatToAct = st.seatToAct == 0 ? 1 : 2;
        }
    }

    function _verifyActionSig(ReplayState memory st, uint32 nonce, Action memory act)
        internal
        view
    {
        bytes32 vHash = _hashVisibleCards(st.visible, st.visibleLen);
        bytes32 structHash = _actionStructHash(st.matchId, nonce, act.seat, act.kind, vHash);
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(structHash);
        address expectedSigner = act.seat == 0 ? st.walletNewer : st.walletOlder;
        if (!SignatureChecker.isValidSignatureNow(expectedSigner, digest, act.sig)) {
            revert BadActionSig();
        }
    }

    function _actionStructHash(uint64 matchId, uint32 nonce, uint8 seat, uint8 kind, bytes32 vHash)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                ACTION_DOMAIN,
                block.chainid,
                address(this),
                uint256(matchId),
                nonce,
                seat,
                kind,
                vHash
            )
        );
    }

    function _hashVisibleCards(uint16[312] memory visible, uint256 len)
        internal
        pure
        returns (bytes32)
    {
        bytes memory packed = new bytes(len * 2);
        for (uint256 i = 0; i < len; i++) {
            uint16 id = visible[i];
            packed[i * 2] = bytes1(uint8(id >> 8));
            packed[i * 2 + 1] = bytes1(uint8(id));
        }
        return keccak256(packed);
    }

    function _addCard(HandAcc memory hand, uint16 cardId) internal pure {
        uint256 rankIndex = uint256(cardId) % 13;
        if (rankIndex == 0) {
            hand.acesAsEleven += 1;
            hand.total += 11;
        } else if (rankIndex >= 9) {
            hand.total += 10;
        } else {
            hand.total += uint8(rankIndex + 1);
        }

        while (hand.total > 21 && hand.acesAsEleven > 0) {
            hand.total -= 10;
            hand.acesAsEleven -= 1;
        }
    }

    // Ranks: 0 = lose, 1 = push, 2 = win, 3 = blackjack
    function _scoreSeat(HandAcc memory seat, HandAcc memory dealer) internal pure returns (uint8) {
        if (seat.total > 21) return 0;
        if (seat.natural && dealer.natural) return 1;
        if (seat.natural) return 3;
        if (dealer.natural) return 0;
        if (dealer.total > 21 || seat.total > dealer.total) return 2;
        if (seat.total < dealer.total) return 0;
        return 1;
    }

    function _compareRanks(uint8 rank0, uint8 rank1) internal pure returns (uint8) {
        if (rank0 > rank1) return RESULT_NEWER;
        if (rank1 > rank0) return RESULT_OLDER;
        return RESULT_PUSH;
    }
}
