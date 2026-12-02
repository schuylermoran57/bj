// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Escrow} from "../src/Escrow.sol";

contract EscrowSettleHarness is Escrow {
    constructor(address usdc_, address feeRecipient_, address owner_)
        Escrow(usdc_, feeRecipient_, owner_)
    {}

    function settleFixture(
        uint64 matchId,
        bytes calldata sigNewer,
        bytes calldata sigOlder,
        Action[] calldata actions
    ) external nonReentrant returns (uint8 result, uint16[] memory draw) {
        Match storage m = matches[matchId];
        if (m.status != MatchStatus.Paired) revert MatchNotPaired();
        if (sigNewer.length != 65 || sigOlder.length != 65) revert BadReveal();
        if (keccak256(sigNewer) != tickets[m.ticketNewer].commit) revert BadReveal();
        if (keccak256(sigOlder) != tickets[m.ticketOlder].commit) revert BadReveal();

        (result, draw) =
            _replayMatch(matchId, sigNewer, sigOlder, actions, m.walletNewer, m.walletOlder, false);
        _finalizeSettlement(m, matchId, result);
    }

    function scoreSeatExternal(
        uint8 seatTotal,
        uint8 seatAces,
        bool seatNatural,
        uint8 dealerTotal,
        uint8 dealerAces,
        bool dealerNatural
    ) external pure returns (uint8) {
        return _scoreSeat(
            HandAcc({total: seatTotal, acesAsEleven: seatAces, natural: seatNatural}),
            HandAcc({total: dealerTotal, acesAsEleven: dealerAces, natural: dealerNatural})
        );
    }

    function compareRanksExternal(uint8 rank0, uint8 rank1) external pure returns (uint8) {
        return _compareRanks(rank0, rank1);
    }
}

contract SettleTest is Test {
    using stdJson for string;

    struct SimDeal {
        uint16[312] shoe;
        uint256 shoeRemaining;
        uint16[6] initial6;
        uint8 seat0Total;
        uint8 seat1Total;
        uint8 dealerTotal;
        uint8 standResult;
    }

    struct RealMatch {
        uint64 ticketOlder;
        uint64 ticketNewer;
        uint64 matchId;
        bytes sigOlder;
        bytes sigNewer;
        uint16[6] initial6;
        uint8 seat0Total;
        uint8 seat1Total;
        uint8 dealerTotal;
    }

    uint256 internal constant ANVIL_PK_0 =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 internal constant ANVIL_PK_1 =
        0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;

    uint256 internal constant INITIAL_MINT = 200_000_000_000;
    uint256 internal constant TIER_20 = 20_000_000;
    uint256 internal constant TIER_50 = 50_000_000;
    uint256 internal constant FEE_20 = 40_000;
    uint256 internal constant PAYOUT_20 = 39_960_000;
    uint256 internal constant FEE_50 = 100_000;
    uint256 internal constant PAYOUT_50 = 99_900_000;

    uint8 internal constant KIND_STAND = 0;
    uint8 internal constant KIND_HIT = 1;
    uint8 internal constant RESULT_NEWER = 0;
    uint8 internal constant RESULT_OLDER = 1;
    uint8 internal constant RESULT_PUSH = 2;

    uint8 internal constant COND_ANY_WIN = 0;
    uint8 internal constant COND_NEWER_WIN = 1;
    uint8 internal constant COND_PUSH = 2;
    uint8 internal constant COND_DEALER_BJ = 3;
    uint8 internal constant COND_SEAT0_LE_11 = 4;
    uint8 internal constant COND_SEAT0_BJ = 5;
    uint8 internal constant COND_SEAT0_HIT_TO_21 = 6;
    uint8 internal constant COND_BOTH_LE_11 = 7;
    uint8 internal constant COND_SEAT0_TWO_HITS_OK = 8;

    MockUSDC internal usdc;
    Escrow internal escrow;
    EscrowSettleHarness internal harness;

    address internal alice;
    uint256 internal aliceKey;
    address internal bob;
    uint256 internal bobKey;
    address internal carol;
    uint256 internal carolKey;
    address internal anvil0;
    address internal anvil1;
    address internal fee;
    address internal owner;

    event Settled(uint64 indexed matchId, uint8 result, uint256 fee);
    event Claimed(address indexed wallet, uint256 amount);

    function setUp() public {
        (alice, aliceKey) = makeAddrAndKey("alice");
        (bob, bobKey) = makeAddrAndKey("bob");
        (carol, carolKey) = makeAddrAndKey("carol");
        anvil0 = vm.addr(ANVIL_PK_0);
        anvil1 = vm.addr(ANVIL_PK_1);
        fee = makeAddr("fee");
        owner = makeAddr("owner");

        usdc = new MockUSDC();
        escrow = new Escrow(address(usdc), fee, owner);
        harness = new EscrowSettleHarness(address(usdc), fee, owner);

        address[5] memory players = [alice, bob, carol, anvil0, anvil1];
        for (uint256 i = 0; i < players.length; i++) {
            usdc.mint(players[i], INITIAL_MINT);
            vm.prank(players[i]);
            usdc.approve(address(escrow), type(uint256).max);
            vm.prank(players[i]);
            usdc.approve(address(harness), type(uint256).max);
        }
    }

    // -------------------------------------------------------------------------
    // Group A: Shared Fixture Parity (fixtures/pvp/hands.json)
    // -------------------------------------------------------------------------

    function test_fixtureSchemaAndAllEightCases() public view {
        string memory json = vm.readFile("../fixtures/pvp/hands.json");
        assertEq(json.readUint(".version"), 1);

        uint256 caseCount = vm.parseJsonArrayLength(json, ".cases");
        assertEq(caseCount, 8);

        string[8] memory expectedNames = [
            "newer-wins-older-loses",
            "equal-ranks-push",
            "newer-blackjack-older-win",
            "both-bust",
            "dealer-peeks-blackjack",
            "hit-busts-seat",
            "dealer-stands-soft-17",
            "hit-to-21-then-stand"
        ];

        for (uint256 i = 0; i < caseCount; i++) {
            string memory base = string.concat(".cases[", vm.toString(i), "]");
            assertEq(json.readString(string.concat(base, ".name")), expectedNames[i]);
        }
    }

    function test_fixtureCasesMatchDrawResultSettledEventAndClaim() public {
        string memory json = vm.readFile("../fixtures/pvp/hands.json");
        uint256 caseCount = vm.parseJsonArrayLength(json, ".cases");

        for (uint256 i = 0; i < caseCount; i++) {
            _runSingleFixtureCase(json, i);
        }

        assertEq(usdc.balanceOf(address(harness)), 0);
    }

    // -------------------------------------------------------------------------
    // Group B: Real Escrow.settle with vm.sign & Anvil Keys (ecrecover)
    // -------------------------------------------------------------------------

    function test_settleWithAnvilKeysDecisiveWinCreditsWinnerAndFee() public {
        RealMatch memory rm = _setupRealQueueMatch(ANVIL_PK_0, ANVIL_PK_1, TIER_20, COND_ANY_WIN);
        Escrow.Action[] memory actions =
            _signStandStand(ANVIL_PK_0, ANVIL_PK_1, rm.matchId, rm.initial6);

        uint8 expectedResult = _simStandResult(rm.matchId, rm.sigNewer, rm.sigOlder);
        assertTrue(expectedResult == RESULT_NEWER || expectedResult == RESULT_OLDER);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(rm.matchId, expectedResult, FEE_20);
        vm.prank(carol);
        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

        address winner = expectedResult == RESULT_NEWER ? anvil1 : anvil0;
        address loser = expectedResult == RESULT_NEWER ? anvil0 : anvil1;
        assertEq(escrow.claimable(winner), PAYOUT_20);
        assertEq(escrow.claimable(loser), 0);
        assertEq(escrow.claimable(fee), FEE_20);

        (,, Escrow.MatchStatus status,,,,,) = escrow.matches(rm.matchId);
        assertEq(uint8(status), uint8(Escrow.MatchStatus.Settled));

        uint256 winnerBefore = usdc.balanceOf(winner);
        uint256 feeBefore = usdc.balanceOf(fee);
        vm.prank(winner);
        escrow.claim();
        vm.prank(fee);
        escrow.claim();

        assertEq(usdc.balanceOf(winner), winnerBefore + PAYOUT_20);
        assertEq(usdc.balanceOf(fee), feeBefore + FEE_20);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_settlePushWithRealSignaturesCreditsBothStakesZeroFee() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_PUSH);
        Escrow.Action[] memory actions = _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(rm.matchId, RESULT_PUSH, 0);
        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

        assertEq(escrow.claimable(bob), TIER_20);
        assertEq(escrow.claimable(alice), TIER_20);
        assertEq(escrow.claimable(fee), 0);

        vm.prank(alice);
        escrow.claim();
        vm.prank(bob);
        escrow.claim();

        assertEq(usdc.balanceOf(alice), INITIAL_MINT);
        assertEq(usdc.balanceOf(bob), INITIAL_MINT);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_settleDealerNatural21WithEmptyActionsAndRealSignatures() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_DEALER_BJ);
        Escrow.Action[] memory emptyActions = new Escrow.Action[](0);

        uint8 expectedResult = _simStandResult(rm.matchId, rm.sigNewer, rm.sigOlder);
        uint256 expectedFee = expectedResult == RESULT_PUSH ? 0 : FEE_20;

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(rm.matchId, expectedResult, expectedFee);
        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, emptyActions);

        _claimAllTwoSeatsAndFee(alice, bob);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_settleMultiHitHandVerifiesUpdatedVisibleCardsHash() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_SEAT0_LE_11);
        SimDeal memory sim = _simDeal(rm.matchId, rm.sigNewer, rm.sigOlder);
        uint16 hitCard = sim.shoe[305];

        Escrow.Action[] memory actions = new Escrow.Action[](3);
        bytes32 vHash5 = _visibleHash5(rm.initial6);
        bytes32 vHash6 = _visibleHash6(rm.initial6, hitCard);

        actions[0] = Escrow.Action({
            seat: 0,
            kind: KIND_HIT,
            sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_HIT, vHash5)
        });
        actions[1] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_STAND, vHash6)
        });
        actions[2] = Escrow.Action({
            seat: 1,
            kind: KIND_STAND,
            sig: _signAction(aliceKey, address(escrow), rm.matchId, 2, 1, KIND_STAND, vHash6)
        });

        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

        (,, Escrow.MatchStatus status,,,,,) = escrow.matches(rm.matchId);
        assertEq(uint8(status), uint8(Escrow.MatchStatus.Settled));
        _claimAllTwoSeatsAndFee(alice, bob);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_settleTwoConsecutiveHitsVerifiesUpdatedVisibleCardsHash() public {
        RealMatch memory rm =
            _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_SEAT0_TWO_HITS_OK);
        Escrow.Action[] memory actions = new Escrow.Action[](4);
        {
            SimDeal memory sim = _simDeal(rm.matchId, rm.sigNewer, rm.sigOlder);
            bytes32 vHash5 = _visibleHash5(rm.initial6);
            bytes32 vHash6 = _visibleHash6(rm.initial6, sim.shoe[305]);
            bytes32 vHash7 = _visibleHash7(rm.initial6, sim.shoe[305], sim.shoe[304]);

            actions[0] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_HIT, vHash5)
            });
            actions[1] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_HIT, vHash6)
            });
            actions[2] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 2, 0, KIND_STAND, vHash7)
            });
            actions[3] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 3, 1, KIND_STAND, vHash7)
            });
        }

        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

        (,, Escrow.MatchStatus status,,,,,) = escrow.matches(rm.matchId);
        assertEq(uint8(status), uint8(Escrow.MatchStatus.Settled));
        _claimAllTwoSeatsAndFee(alice, bob);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_settleWorksWhilePausedAndAccumulatesClaimable() public {
        vm.prank(bob);
        uint64 cancelTicket = escrow.join(TIER_20, keccak256("precredit"));
        vm.prank(bob);
        escrow.cancel(cancelTicket);
        assertEq(escrow.claimable(bob), TIER_20);

        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_NEWER_WIN);
        Escrow.Action[] memory actions = _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);

        vm.prank(owner);
        escrow.pause();
        assertTrue(escrow.paused());

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(rm.matchId, RESULT_NEWER, FEE_20);
        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

        assertEq(escrow.claimable(bob), TIER_20 + PAYOUT_20);
        assertEq(escrow.claimable(alice), 0);
        assertEq(escrow.claimable(fee), FEE_20);

        uint256 bobBefore = usdc.balanceOf(bob);
        vm.prank(bob);
        escrow.claim();
        assertEq(usdc.balanceOf(bob), bobBefore + TIER_20 + PAYOUT_20);

        vm.prank(fee);
        escrow.claim();
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    // -------------------------------------------------------------------------
    // Group C: R4 Direct Friend Match Settlement
    // -------------------------------------------------------------------------

    function test_directMatchSettleAndClaimWithRealSignatures() public {
        vm.prank(carol);
        uint64 carolTicket = escrow.join(TIER_20, keccak256("carol-fifo"));

        uint64 creatorTicket = escrow.nextTicketId();
        uint64 matchId = escrow.nextMatchId();
        {
            uint256 offset = _findChainOffsetForCond(
                aliceKey, bobKey, creatorTicket + 1, creatorTicket, matchId, COND_ANY_WIN
            );
            vm.chainId(31_337 + offset);
        }

        (bytes memory sigOlder, bytes32 commitOlder) =
            _signReveal(aliceKey, address(escrow), creatorTicket);
        (bytes memory sigNewer, bytes32 commitNewer) =
            _signReveal(bobKey, address(escrow), creatorTicket + 1);

        vm.prank(alice);
        assertEq(escrow.createDirect(TIER_20, commitOlder, bob), creatorTicket);
        vm.prank(bob);
        assertEq(escrow.joinDirect(creatorTicket, commitNewer), matchId);

        SimDeal memory sim = _simDeal(matchId, sigNewer, sigOlder);
        Escrow.Action[] memory actions = _signStandStand(aliceKey, bobKey, matchId, sim.initial6);
        uint8 expectedResult = sim.standResult;

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(matchId, expectedResult, FEE_20);
        escrow.settle(matchId, sigNewer, sigOlder, actions);

        address winner = expectedResult == RESULT_NEWER ? bob : alice;
        assertEq(escrow.claimable(winner), PAYOUT_20);
        assertEq(escrow.claimable(fee), FEE_20);

        _claimAllTwoSeatsAndFee(alice, bob);

        (uint64 qHead, uint64 qTail,) = escrow.tierQueues(TIER_20);
        assertEq(qHead, carolTicket);
        assertEq(qTail, carolTicket);
        assertEq(usdc.balanceOf(address(escrow)), TIER_20);
    }

    function test_directMatchWithAuthorizationSettleAndClaim() public {
        uint64 creatorTicket = escrow.nextTicketId();
        uint64 matchId = escrow.nextMatchId();
        {
            uint256 offset = _findChainOffsetForCond(
                aliceKey, bobKey, creatorTicket + 1, creatorTicket, matchId, COND_ANY_WIN
            );
            vm.chainId(31_337 + offset);
        }

        (bytes memory sigOlder, bytes32 commitOlder) =
            _signReveal(aliceKey, address(escrow), creatorTicket);
        (bytes memory sigNewer, bytes32 commitNewer) =
            _signReveal(bobKey, address(escrow), creatorTicket + 1);

        {
            uint256 validBefore = block.timestamp + 1 hours;
            bytes32 nonceA = keccak256("direct-auth-alice");
            (uint8 va, bytes32 ra, bytes32 sa) =
                _signAuth(aliceKey, alice, address(escrow), TIER_50, 0, validBefore, nonceA);
            vm.prank(alice);
            assertEq(
                escrow.createDirectWithAuthorization(
                    TIER_50, commitOlder, bob, 0, validBefore, nonceA, va, ra, sa
                ),
                creatorTicket
            );
        }
        {
            uint256 validBefore = block.timestamp + 1 hours;
            bytes32 nonceB = keccak256("direct-auth-bob");
            (uint8 vb, bytes32 rb, bytes32 sb) =
                _signAuth(bobKey, bob, address(escrow), TIER_50, 0, validBefore, nonceB);
            vm.prank(bob);
            assertEq(
                escrow.joinDirectWithAuthorization(
                    creatorTicket, commitNewer, 0, validBefore, nonceB, vb, rb, sb
                ),
                matchId
            );
        }

        SimDeal memory sim = _simDeal(matchId, sigNewer, sigOlder);
        Escrow.Action[] memory actions = _signStandStand(aliceKey, bobKey, matchId, sim.initial6);
        uint8 expectedResult = sim.standResult;

        vm.expectEmit(true, false, false, true, address(escrow));
        emit Settled(matchId, expectedResult, FEE_50);
        escrow.settle(matchId, sigNewer, sigOlder, actions);

        address winner = expectedResult == RESULT_NEWER ? bob : alice;
        assertEq(escrow.claimable(winner), PAYOUT_50);
        assertEq(escrow.claimable(fee), FEE_50);

        _claimAllTwoSeatsAndFee(alice, bob);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    // -------------------------------------------------------------------------
    // Group D: Negative / Revert Paths (Exact Custom Error Selectors)
    // -------------------------------------------------------------------------

    function test_settleRevertsOnNonExistentUnpairedSettledOrRefundedMatch() public {
        Escrow.Action[] memory empty = new Escrow.Action[](0);

        vm.expectRevert(Escrow.MatchNotPaired.selector);
        escrow.settle(0, hex"00", hex"00", empty);

        vm.expectRevert(Escrow.MatchNotPaired.selector);
        escrow.settle(999, hex"00", hex"00", empty);

        vm.prank(alice);
        escrow.createDirect(TIER_20, keccak256("unjoined"), bob);
        vm.expectRevert(Escrow.MatchNotPaired.selector);
        escrow.settle(1, hex"00", hex"00", empty);

        {
            RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

            vm.expectRevert(Escrow.MatchNotPaired.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

            vm.warp(block.timestamp + escrow.REFUND_WINDOW() + 1);
            vm.expectRevert(Escrow.MatchNotPaired.selector);
            escrow.refundMatch(rm.matchId);
        }

        {
            RealMatch memory rm2 = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
            Escrow.Action[] memory actions2 =
                _signStandStand(aliceKey, bobKey, rm2.matchId, rm2.initial6);
            vm.warp(block.timestamp + escrow.REFUND_WINDOW() + 1);
            escrow.refundMatch(rm2.matchId);

            vm.expectRevert(Escrow.MatchNotPaired.selector);
            escrow.settle(rm2.matchId, rm2.sigNewer, rm2.sigOlder, actions2);
        }
    }

    function test_settleRevertsOnBadRevealCommitLengthAndSigner() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
        Escrow.Action[] memory actions = _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);

        {
            bytes memory tamperedNewer = abi.encodePacked(rm.sigNewer);
            tamperedNewer[0] = bytes1(uint8(tamperedNewer[0]) ^ 0x01);
            vm.expectRevert(Escrow.BadReveal.selector);
            escrow.settle(rm.matchId, tamperedNewer, rm.sigOlder, actions);
        }

        {
            bytes memory tamperedOlder = abi.encodePacked(rm.sigOlder);
            tamperedOlder[0] = bytes1(uint8(tamperedOlder[0]) ^ 0x01);
            vm.expectRevert(Escrow.BadReveal.selector);
            escrow.settle(rm.matchId, rm.sigNewer, tamperedOlder, actions);
        }

        _expectBadRevealForCommittedSig(new bytes(64), rm.sigOlder, true);
        _expectBadRevealForCommittedSig(new bytes(66), rm.sigOlder, true);
        _expectBadRevealForCommittedSig(rm.sigNewer, new bytes(64), false);

        {
            (bytes memory wrongSignerNewer,) =
                _signReveal(carolKey, address(escrow), escrow.nextTicketId() + 1);
            _expectBadRevealForCommittedSig(wrongSignerNewer, rm.sigOlder, true);
        }

        {
            (bytes memory wrongSignerOlder,) =
                _signReveal(carolKey, address(escrow), escrow.nextTicketId());
            _expectBadRevealForCommittedSig(rm.sigNewer, wrongSignerOlder, false);
        }

        {
            (bytes memory wrongTicketSig,) =
                _signReveal(bobKey, address(escrow), escrow.nextTicketId() + 99);
            _expectBadRevealForCommittedSig(wrongTicketSig, rm.sigOlder, true);
        }

        {
            (bytes memory wrongEscrowSig,) =
                _signReveal(bobKey, address(harness), escrow.nextTicketId() + 1);
            _expectBadRevealForCommittedSig(wrongEscrowSig, rm.sigOlder, true);
        }

        {
            (bytes memory wrongChainSig,) = _signRevealForChain(
                bobKey, block.chainid + 1, address(escrow), escrow.nextTicketId() + 1
            );
            _expectBadRevealForCommittedSig(wrongChainSig, rm.sigOlder, true);
        }
    }

    function test_settleRevertsOnBadActionSigWrongActionSignerAndWrongNonce() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
        bytes32 vHash = _visibleHash5(rm.initial6);

        {
            Escrow.Action[] memory badByte =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            badByte[0].sig[0] = bytes1(uint8(badByte[0].sig[0]) ^ 0xff);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, badByte);
        }

        {
            Escrow.Action[] memory shortSig =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            shortSig[0].sig = new bytes(64);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, shortSig);
        }

        {
            Escrow.Action[] memory wrongSeat0 =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            wrongSeat0[0].sig =
                _signAction(aliceKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, wrongSeat0);
        }

        {
            Escrow.Action[] memory wrongSeat1 =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            wrongSeat1[1].sig =
                _signAction(bobKey, address(escrow), rm.matchId, 1, 1, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, wrongSeat1);
        }

        {
            Escrow.Action[] memory wrongNonce0 =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            wrongNonce0[0].sig =
                _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, wrongNonce0);
        }

        {
            Escrow.Action[] memory wrongNonce1 =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            wrongNonce1[1].sig =
                _signAction(aliceKey, address(escrow), rm.matchId, 0, 1, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, wrongNonce1);
        }
    }

    function test_settleRevertsOnSwappedVisibleCardOrStaleVisibleHash() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_SEAT0_LE_11);

        {
            uint16[6] memory swapped = rm.initial6;
            uint16 tmp = swapped[0];
            swapped[0] = swapped[1];
            swapped[1] = tmp;
            bytes32 swappedHash = _visibleHash5(swapped);

            Escrow.Action[] memory badVis0 =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            badVis0[0].sig =
                _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, swappedHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, badVis0);
        }

        {
            bytes32 vHash5 = _visibleHash5(rm.initial6);
            Escrow.Action[] memory staleAfterHit = new Escrow.Action[](3);
            staleAfterHit[0] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_HIT, vHash5)
            });
            staleAfterHit[1] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_STAND, vHash5)
            });
            staleAfterHit[2] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 2, 1, KIND_STAND, vHash5)
            });
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, staleAfterHit);
        }
    }

    function test_settleRevertsOnWrongSeatInvalidKindOrHitOn21() public {
        {
            RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
            bytes32 vHash = _visibleHash5(rm.initial6);

            Escrow.Action[] memory seat1First = new Escrow.Action[](2);
            seat1First[0] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 0, 1, KIND_STAND, vHash)
            });
            seat1First[1] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_STAND, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, seat1First);

            Escrow.Action[] memory seat0Twice = new Escrow.Action[](2);
            seat0Twice[0] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash)
            });
            seat0Twice[1] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 1, 0, KIND_STAND, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, seat0Twice);

            Escrow.Action[] memory badSeat = new Escrow.Action[](1);
            badSeat[0] = Escrow.Action({seat: 2, kind: KIND_STAND, sig: new bytes(65)});
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, badSeat);

            Escrow.Action[] memory badKind = new Escrow.Action[](1);
            badKind[0] = Escrow.Action({
                seat: 0,
                kind: 2,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, 2, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, badKind);
        }

        {
            RealMatch memory rmBj = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_SEAT0_BJ);
            bytes32 vHashBj = _visibleHash5(rmBj.initial6);
            Escrow.Action[] memory hitOnNat = new Escrow.Action[](2);
            hitOnNat[0] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rmBj.matchId, 0, 0, KIND_HIT, vHashBj)
            });
            hitOnNat[1] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rmBj.matchId, 1, 1, KIND_STAND, vHashBj)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rmBj.matchId, rmBj.sigNewer, rmBj.sigOlder, hitOnNat);
        }

        {
            RealMatch memory rmH21 =
                _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_SEAT0_HIT_TO_21);
            SimDeal memory simH21 = _simDeal(rmH21.matchId, rmH21.sigNewer, rmH21.sigOlder);
            bytes32 vHashH5 = _visibleHash5(rmH21.initial6);
            bytes32 vHashH6 = _visibleHash6(rmH21.initial6, simH21.shoe[305]);

            Escrow.Action[] memory hitAfter21 = new Escrow.Action[](3);
            hitAfter21[0] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rmH21.matchId, 0, 0, KIND_HIT, vHashH5)
            });
            hitAfter21[1] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rmH21.matchId, 1, 0, KIND_HIT, vHashH6)
            });
            hitAfter21[2] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(
                    aliceKey, address(escrow), rmH21.matchId, 2, 1, KIND_STAND, vHashH6
                )
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rmH21.matchId, rmH21.sigNewer, rmH21.sigOlder, hitAfter21);
        }
    }

    function test_settleRevertsOnActionAfterDealerNatural21() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_DEALER_BJ);
        bytes32 vHash = _visibleHash5(rm.initial6);

        Escrow.Action[] memory actions = new Escrow.Action[](1);
        actions[0] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash)
        });
        vm.expectRevert(Escrow.ActionOrder.selector);
        escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
    }

    function test_settleRevertsOnIncompleteOrTrailingActions() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_BOTH_LE_11);
        bytes32 vHash = _visibleHash5(rm.initial6);

        {
            Escrow.Action[] memory empty = new Escrow.Action[](0);
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, empty);
        }

        {
            Escrow.Action[] memory onlySeat0 = new Escrow.Action[](1);
            onlySeat0[0] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, onlySeat0);
        }

        {
            Escrow.Action[] memory hit0NoStand = new Escrow.Action[](1);
            hit0NoStand[0] = Escrow.Action({
                seat: 0,
                kind: KIND_HIT,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_HIT, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, hit0NoStand);
        }

        {
            Escrow.Action[] memory hit1NoStand = new Escrow.Action[](2);
            hit1NoStand[0] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash)
            });
            hit1NoStand[1] = Escrow.Action({
                seat: 1,
                kind: KIND_HIT,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 1, 1, KIND_HIT, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, hit1NoStand);
        }

        {
            Escrow.Action[] memory trailing = new Escrow.Action[](3);
            trailing[0] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash)
            });
            trailing[1] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 1, 1, KIND_STAND, vHash)
            });
            trailing[2] = Escrow.Action({
                seat: 1,
                kind: KIND_STAND,
                sig: _signAction(aliceKey, address(escrow), rm.matchId, 2, 1, KIND_STAND, vHash)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, trailing);
        }
    }

    // -------------------------------------------------------------------------
    // Group E: Tier 5 White-Box Action-Domain, Seat-1, Rank-Matrix & Timing
    // -------------------------------------------------------------------------

    function test_settleRejectsWrongActionDomainChainIdEscrowMatchIdKindAndHighS() public {
        RealMatch memory rm = _setupRealQueueMatch(aliceKey, bobKey, TIER_20, COND_ANY_WIN);
        bytes32 vHash = _visibleHash5(rm.initial6);

        // 1. Wrong ACTION_DOMAIN
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            bytes32 badDomainHash = keccak256(
                abi.encode(
                    bytes32("freebj.pvp.action.v2"),
                    block.chainid,
                    address(escrow),
                    uint256(rm.matchId),
                    uint32(0),
                    uint8(0),
                    KIND_STAND,
                    vHash
                )
            );
            (uint8 v, bytes32 r, bytes32 s) =
                vm.sign(bobKey, MessageHashUtils.toEthSignedMessageHash(badDomainHash));
            actions[0].sig = abi.encodePacked(r, s, v);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        // 2. Wrong chainId
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            actions[0].sig = _signActionForChain(
                bobKey, block.chainid + 1, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash
            );
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        // 3. Wrong escrow address
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            actions[0].sig =
                _signAction(bobKey, address(harness), rm.matchId, 0, 0, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        // 4. Wrong matchId
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            actions[0].sig =
                _signAction(bobKey, address(escrow), rm.matchId + 1, 0, 0, KIND_STAND, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        // 5. Kind mismatch (signed HIT, submitted STAND)
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            actions[0].sig = _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_HIT, vHash);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        // 6. Length 0, length 66, and malleable high-s on Action.sig and Reveal sig
        uint256 secp256k1N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        {
            Escrow.Action[] memory actions =
                _signStandStand(aliceKey, bobKey, rm.matchId, rm.initial6);
            actions[0].sig = "";
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

            actions[0].sig = new bytes(66);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);

            bytes memory orig =
                _signAction(bobKey, address(escrow), rm.matchId, 0, 0, KIND_STAND, vHash);
            bytes32 r;
            bytes32 s;
            uint8 v;
            assembly {
                r := mload(add(orig, 32))
                s := mload(add(orig, 64))
                v := byte(0, mload(add(orig, 96)))
            }
            bytes32 highS = bytes32(secp256k1N - uint256(s));
            uint8 flippedV = v == 27 ? 28 : 27;
            actions[0].sig = abi.encodePacked(r, highS, flippedV);
            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(rm.matchId, rm.sigNewer, rm.sigOlder, actions);
        }

        {
            bytes memory revOrig = rm.sigNewer;
            bytes32 rRev;
            bytes32 sRev;
            uint8 vRev;
            assembly {
                rRev := mload(add(revOrig, 32))
                sRev := mload(add(revOrig, 64))
                vRev := byte(0, mload(add(revOrig, 96)))
            }
            bytes32 highSRev = bytes32(secp256k1N - uint256(sRev));
            uint8 flippedVRev = vRev == 27 ? 28 : 27;
            _expectBadRevealForCommittedSig(
                abi.encodePacked(rRev, highSRev, flippedVRev), rm.sigOlder, true
            );
        }
    }

    function test_settleSeat1MultiHitAndBustAutoAdvanceWithRealSignatures() public {
        _testSeat1MultiHitCaseA();
        _testSeat1BustAutoAdvanceCaseB();
    }

    function _findSeat1MultiHitOffset(uint64 tOlder, uint64 tNewer, uint64 mId)
        internal
        returns (uint256)
    {
        for (uint256 offset = 0; offset < 4096; offset++) {
            vm.chainId(31_337 + offset);
            (bytes memory sO,) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sN,) = _signReveal(bobKey, address(escrow), tNewer);
            SimDeal memory sim = _simDeal(mId, sN, sO);
            if (sim.dealerTotal == 21 || sim.seat1Total >= 21) continue;
            uint16[] memory h1 = new uint16[](3);
            h1[0] = sim.initial6[1];
            h1[1] = sim.initial6[4];
            h1[2] = sim.shoe[305];
            if (_simHandTotal(h1) >= 21) continue;
            uint16[] memory h2 = new uint16[](4);
            h2[0] = h1[0];
            h2[1] = h1[1];
            h2[2] = h1[2];
            h2[3] = sim.shoe[304];
            if (_simHandTotal(h2) <= 21) return offset;
        }
        revert("no seat1 multi-hit offset");
    }

    function _buildSeat1MultiHitActions(uint64 mId, SimDeal memory simFinal)
        internal
        view
        returns (Escrow.Action[] memory actions)
    {
        bytes32 v5 = _visibleHash5(simFinal.initial6);
        bytes32 v6 = _visibleHash6(simFinal.initial6, simFinal.shoe[305]);
        bytes32 v7 = _visibleHash7(simFinal.initial6, simFinal.shoe[305], simFinal.shoe[304]);
        actions = new Escrow.Action[](4);
        actions[0] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(bobKey, address(escrow), mId, 0, 0, KIND_STAND, v5)
        });
        actions[1] = Escrow.Action({
            seat: 1,
            kind: KIND_HIT,
            sig: _signAction(aliceKey, address(escrow), mId, 1, 1, KIND_HIT, v5)
        });
        actions[2] = Escrow.Action({
            seat: 1,
            kind: KIND_HIT,
            sig: _signAction(aliceKey, address(escrow), mId, 2, 1, KIND_HIT, v6)
        });
        actions[3] = Escrow.Action({
            seat: 1,
            kind: KIND_STAND,
            sig: _signAction(aliceKey, address(escrow), mId, 3, 1, KIND_STAND, v7)
        });
    }

    function _testSeat1MultiHitCaseA() internal {
        // Case A: Seat 1 hits twice and stands (verifySigs = true)
        uint64 tOlder = escrow.nextTicketId();
        uint64 tNewer = tOlder + 1;
        uint64 mId = escrow.nextMatchId();
        uint256 savedChain = block.chainid;
        uint256 foundOffset = _findSeat1MultiHitOffset(tOlder, tNewer, mId);
        vm.chainId(31_337 + foundOffset);
        (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
        (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(escrow), tNewer);
        vm.prank(alice);
        escrow.join(TIER_20, comO);
        vm.prank(bob);
        escrow.join(TIER_20, comN);
        assertEq(escrow.lockPair(TIER_20), mId);

        SimDeal memory simFinal = _simDeal(mId, sigN, sigO);
        Escrow.Action[] memory actions = _buildSeat1MultiHitActions(mId, simFinal);

        escrow.settle(mId, sigN, sigO, actions);
        _claimAllTwoSeatsAndFee(alice, bob);
        vm.chainId(savedChain);
    }

    function _findSeat1BustOffset(uint64 tOlder, uint64 tNewer, uint64 mId)
        internal
        returns (uint256)
    {
        for (uint256 offset = 0; offset < 4096; offset++) {
            vm.chainId(31_337 + offset);
            (bytes memory sO,) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sN,) = _signReveal(bobKey, address(escrow), tNewer);
            SimDeal memory sim = _simDeal(mId, sN, sO);
            if (sim.dealerTotal == 21 || sim.seat1Total >= 21) continue;
            uint16[] memory h1 = new uint16[](3);
            h1[0] = sim.initial6[1];
            h1[1] = sim.initial6[4];
            h1[2] = sim.shoe[305];
            if (_simHandTotal(h1) > 21) return offset;
        }
        revert("no seat1 bust offset");
    }

    function _buildSeat1BustTrailingActions(uint64 mId, SimDeal memory simFinal)
        internal
        view
        returns (Escrow.Action[] memory badTrailing)
    {
        bytes32 v5 = _visibleHash5(simFinal.initial6);
        bytes32 v6 = _visibleHash6(simFinal.initial6, simFinal.shoe[305]);
        badTrailing = new Escrow.Action[](3);
        badTrailing[0] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(bobKey, address(escrow), mId, 0, 0, KIND_STAND, v5)
        });
        badTrailing[1] = Escrow.Action({
            seat: 1,
            kind: KIND_HIT,
            sig: _signAction(aliceKey, address(escrow), mId, 1, 1, KIND_HIT, v5)
        });
        badTrailing[2] = Escrow.Action({
            seat: 1,
            kind: KIND_STAND,
            sig: _signAction(aliceKey, address(escrow), mId, 2, 1, KIND_STAND, v6)
        });
    }

    function _testSeat1BustAutoAdvanceCaseB() internal {
        // Case B: Seat 1 hits and busts -> trailing Stand reverts ActionOrder; else settles
        uint64 tOlder = escrow.nextTicketId();
        uint64 tNewer = tOlder + 1;
        uint64 mId = escrow.nextMatchId();
        uint256 savedChain = block.chainid;
        uint256 foundOffset = _findSeat1BustOffset(tOlder, tNewer, mId);
        vm.chainId(31_337 + foundOffset);
        (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
        (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(escrow), tNewer);
        vm.prank(alice);
        escrow.join(TIER_20, comO);
        vm.prank(bob);
        escrow.join(TIER_20, comN);
        escrow.lockPair(TIER_20);

        SimDeal memory simFinal = _simDeal(mId, sigN, sigO);
        Escrow.Action[] memory badTrailing = _buildSeat1BustTrailingActions(mId, simFinal);
        vm.expectRevert(Escrow.ActionOrder.selector);
        escrow.settle(mId, sigN, sigO, badTrailing);

        Escrow.Action[] memory validBust = new Escrow.Action[](2);
        validBust[0] = badTrailing[0];
        validBust[1] = badTrailing[1];
        escrow.settle(mId, sigN, sigO, validBust);
        _claimAllTwoSeatsAndFee(alice, bob);
        vm.chainId(savedChain);
    }

    function test_settleSeat1HitOn21DealerBustAceDemotionAndRankMatrix() public {
        // 1. Seat 1 dealt 21 rejects KIND_HIT, and !dealerNat && !seat0Nat && seat1Nat => OLDER
        {
            uint64 tOlder = escrow.nextTicketId();
            uint64 tNewer = tOlder + 1;
            uint64 mId = escrow.nextMatchId();
            uint256 savedChain = block.chainid;
            uint256 foundOffset;
            bool found;
            for (uint256 offset = 0; offset < 4096; offset++) {
                vm.chainId(31_337 + offset);
                (bytes memory sO,) = _signReveal(aliceKey, address(escrow), tOlder);
                (bytes memory sN,) = _signReveal(bobKey, address(escrow), tNewer);
                SimDeal memory sim = _simDeal(mId, sN, sO);
                if (sim.dealerTotal != 21 && sim.seat0Total != 21 && sim.seat1Total == 21) {
                    foundOffset = offset;
                    found = true;
                    break;
                }
            }
            assertTrue(found);
            vm.chainId(31_337 + foundOffset);
            (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(escrow), tNewer);
            vm.prank(alice);
            escrow.join(TIER_20, comO);
            vm.prank(bob);
            escrow.join(TIER_20, comN);
            escrow.lockPair(TIER_20);

            SimDeal memory simFinal = _simDeal(mId, sigN, sigO);
            bytes32 v5 = _visibleHash5(simFinal.initial6);
            Escrow.Action[] memory badHit = new Escrow.Action[](2);
            badHit[0] = Escrow.Action({
                seat: 0,
                kind: KIND_STAND,
                sig: _signAction(bobKey, address(escrow), mId, 0, 0, KIND_STAND, v5)
            });
            badHit[1] = Escrow.Action({
                seat: 1,
                kind: KIND_HIT,
                sig: _signAction(aliceKey, address(escrow), mId, 1, 1, KIND_HIT, v5)
            });
            vm.expectRevert(Escrow.ActionOrder.selector);
            escrow.settle(mId, sigN, sigO, badHit);

            Escrow.Action[] memory valid = _signStandStand(aliceKey, bobKey, mId, simFinal.initial6);
            vm.expectEmit(true, false, false, true, address(escrow));
            emit Settled(mId, RESULT_OLDER, FEE_20);
            escrow.settle(mId, sigN, sigO, valid);
            assertEq(escrow.claimable(alice), PAYOUT_20);
            _claimAllTwoSeatsAndFee(alice, bob);
            vm.chainId(savedChain);
        }

        // 2. Dealer soft-to-hard Ace demotion (< 17 after demotion -> draws 4th card) & bust
        {
            uint64 tOlder = escrow.nextTicketId();
            uint64 tNewer = tOlder + 1;
            uint64 mId = escrow.nextMatchId();
            uint256 savedChain = block.chainid;
            uint256 foundOffset;
            bool found;
            for (uint256 offset = 0; offset < 4096; offset++) {
                vm.chainId(31_337 + offset);
                (bytes memory sO,) = _signReveal(aliceKey, address(escrow), tOlder);
                (bytes memory sN,) = _signReveal(bobKey, address(escrow), tNewer);
                SimDeal memory sim = _simDeal(mId, sN, sO);
                if (sim.dealerTotal >= 17) continue;
                if (_simAcesAsEleven2(sim.initial6[2], sim.initial6[5]) == 0) continue;
                uint16[] memory d3 = new uint16[](3);
                d3[0] = sim.initial6[2];
                d3[1] = sim.initial6[5];
                d3[2] = sim.shoe[305];
                uint8 t3 = _simHandTotal(d3);
                if (t3 >= 17) continue;
                uint16[] memory d4 = new uint16[](4);
                d4[0] = d3[0];
                d4[1] = d3[1];
                d4[2] = d3[2];
                d4[3] = sim.shoe[304];
                if (_simHandTotal(d4) > 21) {
                    foundOffset = offset;
                    found = true;
                    break;
                }
            }
            assertTrue(found);
            vm.chainId(31_337 + foundOffset);
            (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(escrow), tNewer);
            vm.prank(alice);
            escrow.join(TIER_20, comO);
            vm.prank(bob);
            escrow.join(TIER_20, comN);
            escrow.lockPair(TIER_20);

            SimDeal memory simFinal = _simDeal(mId, sigN, sigO);
            Escrow.Action[] memory valid = _signStandStand(aliceKey, bobKey, mId, simFinal.initial6);
            escrow.settle(mId, sigN, sigO, valid);
            _claimAllTwoSeatsAndFee(alice, bob);
            vm.chainId(savedChain);
        }

        // 3. Full rank matrix & dealer-natural / seat-scoring invariants via harness
        assertEq(harness.scoreSeatExternal(22, 0, false, 18, 0, false), 0);
        assertEq(harness.scoreSeatExternal(21, 1, true, 21, 1, true), 1);
        assertEq(harness.scoreSeatExternal(21, 1, true, 21, 0, false), 3);
        assertEq(harness.scoreSeatExternal(21, 0, false, 21, 1, true), 0);
        assertEq(harness.scoreSeatExternal(18, 0, false, 22, 0, false), 2);
        assertEq(harness.scoreSeatExternal(19, 0, false, 18, 0, false), 2);
        assertEq(harness.scoreSeatExternal(17, 0, false, 18, 0, false), 0);
        assertEq(harness.scoreSeatExternal(18, 0, false, 18, 0, false), 1);

        assertEq(harness.compareRanksExternal(2, 3), RESULT_OLDER);
        assertEq(harness.compareRanksExternal(3, 3), RESULT_PUSH);
        assertEq(harness.compareRanksExternal(1, 1), RESULT_PUSH);
        assertEq(harness.compareRanksExternal(1, 0), RESULT_NEWER);
        assertEq(harness.compareRanksExternal(0, 1), RESULT_OLDER);
        assertEq(harness.compareRanksExternal(2, 1), RESULT_NEWER);
        assertEq(harness.compareRanksExternal(1, 2), RESULT_OLDER);
    }

    function test_settleDealerNaturalOlderWinAndSelfMatchAndPostRefundWindowSettle() public {
        // 1. Dealer natural 21 && !seat0.natural && seat1.natural => RESULT_OLDER + fee
        {
            uint64 tOlder = escrow.nextTicketId();
            uint64 tNewer = tOlder + 1;
            uint64 mId = escrow.nextMatchId();
            uint256 savedChain = block.chainid;
            uint256 foundOffset;
            bool found;
            for (uint256 offset = 0; offset < 8192; offset++) {
                vm.chainId(31_337 + offset);
                (bytes memory sO,) = _signReveal(aliceKey, address(escrow), tOlder);
                (bytes memory sN,) = _signReveal(bobKey, address(escrow), tNewer);
                SimDeal memory sim = _simDeal(mId, sN, sO);
                if (sim.dealerTotal == 21 && sim.seat0Total != 21 && sim.seat1Total == 21) {
                    foundOffset = offset;
                    found = true;
                    break;
                }
            }
            assertTrue(found);
            vm.chainId(31_337 + foundOffset);
            (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(escrow), tNewer);
            vm.prank(alice);
            escrow.join(TIER_20, comO);
            vm.prank(bob);
            escrow.join(TIER_20, comN);
            escrow.lockPair(TIER_20);

            Escrow.Action[] memory empty = new Escrow.Action[](0);
            vm.expectEmit(true, false, false, true, address(escrow));
            emit Settled(mId, RESULT_OLDER, FEE_20);
            escrow.settle(mId, sigN, sigO, empty);
            assertEq(escrow.claimable(alice), PAYOUT_20);
            assertEq(escrow.claimable(bob), 0);
            assertEq(escrow.claimable(fee), FEE_20);
            _claimAllTwoSeatsAndFee(alice, bob);
            vm.chainId(savedChain);
        }

        // 2. Self-match in FIFO queue (alice vs alice) + settle AFTER REFUND_WINDOW
        {
            uint64 tOlder = escrow.nextTicketId();
            uint64 tNewer = tOlder + 1;
            uint64 mId = escrow.nextMatchId();
            uint256 savedChain = block.chainid;
            uint256 offset =
                _findChainOffsetForCond(aliceKey, aliceKey, tNewer, tOlder, mId, COND_PUSH);
            vm.chainId(31_337 + offset);
            (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(escrow), tOlder);
            (bytes memory sigN, bytes32 comN) = _signReveal(aliceKey, address(escrow), tNewer);
            vm.prank(alice);
            escrow.join(TIER_20, comO);
            vm.prank(alice);
            escrow.join(TIER_20, comN);
            escrow.lockPair(TIER_20);

            SimDeal memory sim = _simDeal(mId, sigN, sigO);
            Escrow.Action[] memory actions = _signStandStand(aliceKey, aliceKey, mId, sim.initial6);

            // Warp past REFUND_WINDOW before calling settle (refundMatch was not called)
            vm.warp(block.timestamp + escrow.REFUND_WINDOW() + 5);
            escrow.settle(mId, sigN, sigO, actions);
            assertEq(escrow.claimable(alice), 2 * TIER_20);

            vm.expectRevert(Escrow.MatchNotPaired.selector);
            escrow.refundMatch(mId);

            vm.prank(alice);
            escrow.claim();
            assertEq(usdc.balanceOf(address(escrow)), 0);
            vm.chainId(savedChain);
        }
    }

    function test_settleWhenWinnerIsFeeRecipientAndMaxTierFeeExact() public {
        Escrow selfFeeEscrow = new Escrow(address(usdc), bob, owner);
        uint256 maxTier = 10_000_000_000;
        vm.prank(alice);
        usdc.approve(address(selfFeeEscrow), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(selfFeeEscrow), type(uint256).max);

        uint64 tOlder = selfFeeEscrow.nextTicketId();
        uint64 tNewer = tOlder + 1;
        uint64 mId = selfFeeEscrow.nextMatchId();
        uint256 savedChain = block.chainid;
        _warpChainIdForNewerStandWin(address(selfFeeEscrow), tOlder, tNewer, mId);

        (bytes memory sigO, bytes32 comO) = _signReveal(aliceKey, address(selfFeeEscrow), tOlder);
        (bytes memory sigN, bytes32 comN) = _signReveal(bobKey, address(selfFeeEscrow), tNewer);

        vm.prank(alice);
        selfFeeEscrow.join(maxTier, comO);
        vm.prank(bob);
        selfFeeEscrow.join(maxTier, comN);
        selfFeeEscrow.lockPair(maxTier);

        _settleSelfFeeMaxTierStand(selfFeeEscrow, mId, sigN, sigO);

        assertEq(selfFeeEscrow.claimable(bob), 2 * maxTier);
        vm.prank(bob);
        selfFeeEscrow.claim();
        assertEq(usdc.balanceOf(address(selfFeeEscrow)), 0);
        vm.chainId(savedChain);
    }

    function _warpChainIdForNewerStandWin(
        address targetEscrow,
        uint64 tOlder,
        uint64 tNewer,
        uint64 mId
    ) internal {
        for (uint256 offset = 0; offset < 2048; offset++) {
            vm.chainId(31_337 + offset);
            (bytes memory sO,) = _signReveal(aliceKey, targetEscrow, tOlder);
            (bytes memory sN,) = _signReveal(bobKey, targetEscrow, tNewer);
            SimDeal memory sim = _simDeal(mId, sN, sO);
            if (sim.dealerTotal != 21 && sim.standResult == RESULT_NEWER) {
                return;
            }
        }
        fail("no newer stand win chainId found");
    }

    function _settleSelfFeeMaxTierStand(
        Escrow selfFeeEscrow,
        uint64 mId,
        bytes memory sigN,
        bytes memory sigO
    ) internal {
        SimDeal memory sim = _simDeal(mId, sigN, sigO);
        bytes32 v5 = _visibleHash5(sim.initial6);
        Escrow.Action[] memory actions = new Escrow.Action[](2);
        actions[0] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(bobKey, address(selfFeeEscrow), mId, 0, 0, KIND_STAND, v5)
        });
        actions[1] = Escrow.Action({
            seat: 1,
            kind: KIND_STAND,
            sig: _signAction(aliceKey, address(selfFeeEscrow), mId, 1, 1, KIND_STAND, v5)
        });

        vm.expectEmit(true, false, false, true, address(selfFeeEscrow));
        emit Settled(mId, RESULT_NEWER, 20_000_000);
        selfFeeEscrow.settle(mId, sigN, sigO, actions);
    }

    // -------------------------------------------------------------------------
    // Internal Fixture & Signing Helpers
    // -------------------------------------------------------------------------

    function _runSingleFixtureCase(string memory json, uint256 caseIdx) internal {
        string memory base = string.concat(".cases[", vm.toString(caseIdx), "]");
        bytes memory sigNewer = json.readBytes(string.concat(base, ".sigNewer"));
        bytes memory sigOlder = json.readBytes(string.concat(base, ".sigOlder"));
        uint64 matchId;
        {
            uint64 fixtureMatchId =
                uint64(vm.parseUint(json.readString(string.concat(base, ".matchId"))));
            vm.prank(alice);
            harness.join(TIER_20, keccak256(sigOlder));
            vm.prank(bob);
            harness.join(TIER_20, keccak256(sigNewer));
            matchId = harness.lockPair(TIER_20);
            assertEq(matchId, fixtureMatchId);
        }

        uint8 expectedResult = _parseResult(json.readString(string.concat(base, ".result")));
        Escrow.Action[] memory actions = _readFixtureActions(json, base);

        vm.expectEmit(true, false, false, true, address(harness));
        emit Settled(matchId, expectedResult, expectedResult == RESULT_PUSH ? 0 : FEE_20);
        (uint8 actualResult, uint16[] memory actualDraw) =
            harness.settleFixture(matchId, sigNewer, sigOlder, actions);

        assertEq(actualResult, expectedResult);
        {
            uint256[] memory expectedDraw = json.readUintArray(string.concat(base, ".draw"));
            assertEq(actualDraw.length, expectedDraw.length);
            for (uint256 k = 0; k < expectedDraw.length; k++) {
                assertEq(uint256(actualDraw[k]), expectedDraw[k]);
            }
        }

        if (expectedResult == RESULT_NEWER) {
            assertEq(harness.claimable(bob), PAYOUT_20);
            assertEq(harness.claimable(alice), 0);
            assertEq(harness.claimable(fee), FEE_20);
        } else if (expectedResult == RESULT_OLDER) {
            assertEq(harness.claimable(alice), PAYOUT_20);
            assertEq(harness.claimable(bob), 0);
            assertEq(harness.claimable(fee), FEE_20);
        } else {
            assertEq(harness.claimable(bob), TIER_20);
            assertEq(harness.claimable(alice), TIER_20);
            assertEq(harness.claimable(fee), 0);
        }

        _claimHarnessAll();
    }

    function _readFixtureActions(string memory json, string memory base)
        internal
        pure
        returns (Escrow.Action[] memory actions)
    {
        uint256 actionLen = vm.parseJsonArrayLength(json, string.concat(base, ".actions"));
        actions = new Escrow.Action[](actionLen);
        for (uint256 j = 0; j < actionLen; j++) {
            string memory aBase = string.concat(base, ".actions[", vm.toString(j), "]");
            actions[j] = Escrow.Action({
                seat: uint8(json.readUint(string.concat(aBase, ".seat"))),
                kind: _parseKind(json.readString(string.concat(aBase, ".kind"))),
                sig: ""
            });
        }
    }

    function _claimHarnessAll() internal {
        if (harness.claimable(alice) > 0) {
            vm.prank(alice);
            harness.claim();
        }
        if (harness.claimable(bob) > 0) {
            vm.prank(bob);
            harness.claim();
        }
        if (harness.claimable(fee) > 0) {
            vm.prank(fee);
            harness.claim();
        }
    }

    function _claimAllTwoSeatsAndFee(address olderAddr, address newerAddr) internal {
        if (escrow.claimable(olderAddr) > 0) {
            vm.prank(olderAddr);
            escrow.claim();
        }
        if (escrow.claimable(newerAddr) > 0) {
            vm.prank(newerAddr);
            escrow.claim();
        }
        if (escrow.claimable(fee) > 0) {
            vm.prank(fee);
            escrow.claim();
        }
    }

    function _expectBadRevealForCommittedSig(
        bytes memory badNewer,
        bytes memory badOlder,
        bool testNewer
    ) internal {
        uint64 tOlder = escrow.nextTicketId();
        uint64 tNewer = tOlder + 1;
        uint64 mId = escrow.nextMatchId();

        bytes memory sOlder = badOlder;
        bytes memory sNewer = badNewer;
        if (testNewer) {
            (sOlder,) = _signReveal(aliceKey, address(escrow), tOlder);
        } else {
            (sNewer,) = _signReveal(bobKey, address(escrow), tNewer);
        }

        vm.prank(alice);
        escrow.join(TIER_20, keccak256(sOlder));
        vm.prank(bob);
        escrow.join(TIER_20, keccak256(sNewer));
        escrow.lockPair(TIER_20);

        Escrow.Action[] memory empty = new Escrow.Action[](0);
        vm.expectRevert(Escrow.BadReveal.selector);
        escrow.settle(mId, sNewer, sOlder, empty);
    }

    function _setupRealQueueMatch(uint256 olderPk, uint256 newerPk, uint256 tier, uint8 cond)
        internal
        returns (RealMatch memory rm)
    {
        rm.ticketOlder = escrow.nextTicketId();
        rm.ticketNewer = rm.ticketOlder + 1;
        rm.matchId = escrow.nextMatchId();

        uint256 offset = _findChainOffsetForCond(
            olderPk, newerPk, rm.ticketNewer, rm.ticketOlder, rm.matchId, cond
        );
        vm.chainId(31_337 + offset);

        bytes32 commitOlder;
        bytes32 commitNewer;
        (rm.sigOlder, commitOlder) = _signReveal(olderPk, address(escrow), rm.ticketOlder);
        (rm.sigNewer, commitNewer) = _signReveal(newerPk, address(escrow), rm.ticketNewer);

        vm.prank(vm.addr(olderPk));
        escrow.join(tier, commitOlder);
        vm.prank(vm.addr(newerPk));
        escrow.join(tier, commitNewer);
        uint64 actualMatchId = escrow.lockPair(tier);
        assertEq(actualMatchId, rm.matchId);

        SimDeal memory sim = _simDeal(rm.matchId, rm.sigNewer, rm.sigOlder);
        rm.initial6 = sim.initial6;
        rm.seat0Total = sim.seat0Total;
        rm.seat1Total = sim.seat1Total;
        rm.dealerTotal = sim.dealerTotal;
    }

    function _findChainOffsetForCond(
        uint256 olderPk,
        uint256 newerPk,
        uint64 ticketNewer,
        uint64 ticketOlder,
        uint64 matchId,
        uint8 cond
    ) internal returns (uint256) {
        uint256 savedChain = block.chainid;
        for (uint256 offset = 0; offset < 2048; offset++) {
            vm.chainId(31_337 + offset);
            (bytes memory sOlder,) = _signReveal(olderPk, address(escrow), ticketOlder);
            (bytes memory sNewer,) = _signReveal(newerPk, address(escrow), ticketNewer);

            SimDeal memory sim = _simDeal(matchId, sNewer, sOlder);
            if (_matchesCondition(sim, cond)) {
                vm.chainId(savedChain);
                return offset;
            }
        }
        vm.chainId(savedChain);
        revert("condition not found");
    }

    function _matchesCondition(SimDeal memory sim, uint8 cond) internal pure returns (bool) {
        if (cond == COND_DEALER_BJ) {
            return sim.dealerTotal == 21;
        }
        if (sim.dealerTotal == 21) {
            return false;
        }
        if (cond == COND_ANY_WIN) {
            return sim.standResult != RESULT_PUSH;
        }
        if (cond == COND_NEWER_WIN) {
            return sim.standResult == RESULT_NEWER;
        }
        if (cond == COND_PUSH) {
            return sim.standResult == RESULT_PUSH;
        }
        if (cond == COND_SEAT0_LE_11) {
            return sim.seat0Total <= 11;
        }
        if (cond == COND_BOTH_LE_11) {
            return sim.seat0Total <= 11 && sim.seat1Total <= 11;
        }
        if (cond == COND_SEAT0_BJ) {
            return sim.seat0Total == 21;
        }
        if (cond == COND_SEAT0_HIT_TO_21) {
            if (sim.seat0Total >= 21) return false;
            uint16[] memory s0 = new uint16[](3);
            s0[0] = sim.initial6[0];
            s0[1] = sim.initial6[3];
            s0[2] = sim.shoe[305];
            return _simHandTotal(s0) == 21;
        }
        if (cond == COND_SEAT0_TWO_HITS_OK) {
            if (sim.seat0Total >= 21) return false;
            uint16[] memory s0 = new uint16[](3);
            s0[0] = sim.initial6[0];
            s0[1] = sim.initial6[3];
            s0[2] = sim.shoe[305];
            if (_simHandTotal(s0) >= 21) return false;
            uint16[] memory s0Two = new uint16[](4);
            s0Two[0] = sim.initial6[0];
            s0Two[1] = sim.initial6[3];
            s0Two[2] = sim.shoe[305];
            s0Two[3] = sim.shoe[304];
            return _simHandTotal(s0Two) <= 21;
        }
        return false;
    }

    function _simDeal(uint64 matchId, bytes memory sigNewer, bytes memory sigOlder)
        internal
        pure
        returns (SimDeal memory sim)
    {
        for (uint256 i = 0; i < 312; i++) {
            sim.shoe[i] = uint16(i);
        }
        bytes32 cursor = keccak256(abi.encodePacked(sigNewer, sigOlder, uint256(matchId)));
        for (uint256 index = 311; index > 0; index--) {
            uint256 swap = uint256(cursor) % (index + 1);
            uint16 tmp = sim.shoe[index];
            sim.shoe[index] = sim.shoe[swap];
            sim.shoe[swap] = tmp;
            assembly {
                mstore(0x00, cursor)
                cursor := keccak256(0x00, 0x20)
            }
        }
        for (uint256 k = 0; k < 6; k++) {
            sim.initial6[k] = sim.shoe[311 - k];
        }
        sim.shoeRemaining = 306;

        uint16[] memory s0 = new uint16[](2);
        s0[0] = sim.initial6[0];
        s0[1] = sim.initial6[3];
        sim.seat0Total = _simHandTotal(s0);

        uint16[] memory s1 = new uint16[](2);
        s1[0] = sim.initial6[1];
        s1[1] = sim.initial6[4];
        sim.seat1Total = _simHandTotal(s1);

        uint16[] memory d = new uint16[](2);
        d[0] = sim.initial6[2];
        d[1] = sim.initial6[5];
        sim.dealerTotal = _simHandTotal(d);

        sim.standResult = _simStandResultFromSim(sim);
    }

    function _simStandResult(uint64 matchId, bytes memory sigNewer, bytes memory sigOlder)
        internal
        pure
        returns (uint8)
    {
        SimDeal memory sim = _simDeal(matchId, sigNewer, sigOlder);
        return sim.standResult;
    }

    function _simStandResultFromSim(SimDeal memory sim) internal pure returns (uint8) {
        bool dNat = sim.dealerTotal == 21;
        bool s0Nat = sim.seat0Total == 21;
        bool s1Nat = sim.seat1Total == 21;

        if (dNat) {
            uint8 r0 = s0Nat ? 1 : 0;
            uint8 r1 = s1Nat ? 1 : 0;
            return r0 > r1 ? RESULT_NEWER : (r1 > r0 ? RESULT_OLDER : RESULT_PUSH);
        }

        uint8 dTotal = sim.dealerTotal;
        uint8 dAces = _simAcesAsEleven2(sim.initial6[2], sim.initial6[5]);
        uint256 rem = sim.shoeRemaining;
        while (dTotal < 17) {
            rem -= 1;
            uint16 c = sim.shoe[rem];
            uint256 rIdx = uint256(c) % 13;
            if (rIdx == 0) {
                dAces += 1;
                dTotal += 11;
            } else if (rIdx >= 9) {
                dTotal += 10;
            } else {
                dTotal += uint8(rIdx + 1);
            }
            while (dTotal > 21 && dAces > 0) {
                dTotal -= 10;
                dAces -= 1;
            }
        }

        uint8 rank0 = _simRank(sim.seat0Total, s0Nat, dTotal);
        uint8 rank1 = _simRank(sim.seat1Total, s1Nat, dTotal);
        if (rank0 > rank1) return RESULT_NEWER;
        if (rank1 > rank0) return RESULT_OLDER;
        return RESULT_PUSH;
    }

    function _simAcesAsEleven2(uint16 c0, uint16 c1) internal pure returns (uint8 aces) {
        uint8 total = 0;
        uint16[2] memory cs = [c0, c1];
        for (uint256 i = 0; i < 2; i++) {
            uint256 rIdx = uint256(cs[i]) % 13;
            if (rIdx == 0) {
                aces += 1;
                total += 11;
            } else if (rIdx >= 9) {
                total += 10;
            } else {
                total += uint8(rIdx + 1);
            }
        }
        while (total > 21 && aces > 0) {
            total -= 10;
            aces -= 1;
        }
    }

    function _simRank(uint8 sTotal, bool sNat, uint8 dTotal) internal pure returns (uint8) {
        if (sTotal > 21) return 0;
        if (sNat) return 3;
        if (dTotal > 21 || sTotal > dTotal) return 2;
        if (sTotal < dTotal) return 0;
        return 1;
    }

    function _simHandTotal(uint16[] memory cards) internal pure returns (uint8 total) {
        uint8 aces = 0;
        for (uint256 i = 0; i < cards.length; i++) {
            uint256 rIdx = uint256(cards[i]) % 13;
            if (rIdx == 0) {
                aces += 1;
                total += 11;
            } else if (rIdx >= 9) {
                total += 10;
            } else {
                total += uint8(rIdx + 1);
            }
        }
        while (total > 21 && aces > 0) {
            total -= 10;
            aces -= 1;
        }
    }

    function _signStandStand(
        uint256 olderPk,
        uint256 newerPk,
        uint64 matchId,
        uint16[6] memory initial6
    ) internal view returns (Escrow.Action[] memory actions) {
        bytes32 vHash = _visibleHash5(initial6);
        actions = new Escrow.Action[](2);
        actions[0] = Escrow.Action({
            seat: 0,
            kind: KIND_STAND,
            sig: _signAction(newerPk, address(escrow), matchId, 0, 0, KIND_STAND, vHash)
        });
        actions[1] = Escrow.Action({
            seat: 1,
            kind: KIND_STAND,
            sig: _signAction(olderPk, address(escrow), matchId, 1, 1, KIND_STAND, vHash)
        });
    }

    function _signReveal(uint256 pk, address targetEscrow, uint64 ticketId)
        internal
        view
        returns (bytes memory sig, bytes32 commit)
    {
        return _signRevealForChain(pk, block.chainid, targetEscrow, ticketId);
    }

    function _signRevealForChain(uint256 pk, uint256 chainId, address targetEscrow, uint64 ticketId)
        internal
        pure
        returns (bytes memory sig, bytes32 commit)
    {
        string memory msgStr = string.concat(
            "freebj:pvp:seed:",
            vm.toString(chainId),
            ":",
            vm.toLowercase(vm.toString(targetEscrow)),
            ":",
            vm.toString(uint256(ticketId))
        );
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(bytes(msgStr));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        sig = abi.encodePacked(r, s, v);
        commit = keccak256(sig);
    }

    function _signAction(
        uint256 pk,
        address targetEscrow,
        uint64 matchId,
        uint32 nonce,
        uint8 seat,
        uint8 kind,
        bytes32 visibleHash
    ) internal view returns (bytes memory) {
        return _signActionForChain(
            pk, block.chainid, targetEscrow, matchId, nonce, seat, kind, visibleHash
        );
    }

    function _signActionForChain(
        uint256 pk,
        uint256 chainId,
        address targetEscrow,
        uint64 matchId,
        uint32 nonce,
        uint8 seat,
        uint8 kind,
        bytes32 visibleHash
    ) internal pure returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                bytes32("freebj.pvp.action.v1"),
                chainId,
                targetEscrow,
                uint256(matchId),
                nonce,
                seat,
                kind,
                visibleHash
            )
        );
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(structHash);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _visibleHash5(uint16[6] memory initial6) internal pure returns (bytes32) {
        bytes memory packed = new bytes(10);
        for (uint256 i = 0; i < 5; i++) {
            uint16 id = initial6[i];
            packed[i * 2] = bytes1(uint8(id >> 8));
            packed[i * 2 + 1] = bytes1(uint8(id));
        }
        return keccak256(packed);
    }

    function _visibleHash6(uint16[6] memory initial6, uint16 card5)
        internal
        pure
        returns (bytes32)
    {
        bytes memory packed = new bytes(12);
        for (uint256 i = 0; i < 5; i++) {
            uint16 id = initial6[i];
            packed[i * 2] = bytes1(uint8(id >> 8));
            packed[i * 2 + 1] = bytes1(uint8(id));
        }
        packed[10] = bytes1(uint8(card5 >> 8));
        packed[11] = bytes1(uint8(card5));
        return keccak256(packed);
    }

    function _visibleHash7(uint16[6] memory initial6, uint16 card5, uint16 card6)
        internal
        pure
        returns (bytes32)
    {
        bytes memory packed = new bytes(14);
        for (uint256 i = 0; i < 5; i++) {
            uint16 id = initial6[i];
            packed[i * 2] = bytes1(uint8(id >> 8));
            packed[i * 2 + 1] = bytes1(uint8(id));
        }
        packed[10] = bytes1(uint8(card5 >> 8));
        packed[11] = bytes1(uint8(card5));
        packed[12] = bytes1(uint8(card6 >> 8));
        packed[13] = bytes1(uint8(card6));
        return keccak256(packed);
    }

    function _signAuth(
        uint256 pk,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 structHash = keccak256(
            abi.encode(
                usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
                from,
                to,
                value,
                validAfter,
                validBefore,
                nonce
            )
        );
        bytes32 digest =
            keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (v, r, s) = vm.sign(pk, digest);
    }

    function _parseResult(string memory s) internal pure returns (uint8) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("newer")) return RESULT_NEWER;
        if (h == keccak256("older")) return RESULT_OLDER;
        if (h == keccak256("push")) return RESULT_PUSH;
        revert("bad result");
    }

    function _parseKind(string memory s) internal pure returns (uint8) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("stand")) return KIND_STAND;
        if (h == keccak256("hit")) return KIND_HIT;
        revert("bad kind");
    }
}
