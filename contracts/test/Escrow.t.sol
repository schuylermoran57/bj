// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Escrow} from "../src/Escrow.sol";

contract FalseEscrowToken {
    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

contract EvilEscrowToken {
    enum AttackMode {
        None,
        Join,
        JoinWithAuth,
        CreateDirect,
        CreateDirectWithAuth,
        JoinDirect,
        JoinDirectWithAuth,
        Cancel,
        LockPair,
        RefundMatch,
        Claim
    }

    Escrow public escrow;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    AttackMode public transferFromMode;
    AttackMode public transferMode;
    AttackMode public authMode;
    uint64 public targetId;
    address public targetOpponent;
    uint256 public attackTier = 20_000_000;

    bool public nestedSucceeded;
    bytes public lastRevert;
    uint256 public callbackCount;
    bool private _inCallback;

    function setEscrow(address next) external {
        escrow = Escrow(next);
    }

    function resetResult() external {
        nestedSucceeded = false;
        delete lastRevert;
        callbackCount = 0;
    }

    function setModes(AttackMode onTransferFrom, AttackMode onTransfer, AttackMode onAuth)
        external
    {
        transferFromMode = onTransferFrom;
        transferMode = onTransfer;
        authMode = onAuth;
    }

    function setTargets(uint64 nextTargetId, address nextOpponent, uint256 nextTier) external {
        targetId = nextTargetId;
        targetOpponent = nextOpponent;
        attackTier = nextTier;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allow");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        _executeAttack(transferFromMode);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        _executeAttack(transferMode);
        return true;
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256,
        uint256,
        bytes32,
        uint8,
        bytes32,
        bytes32
    ) external {
        balanceOf[from] -= value;
        balanceOf[to] += value;
        _executeAttack(authMode);
    }

    function _executeAttack(AttackMode mode) internal {
        if (mode == AttackMode.None || _inCallback || address(escrow) == address(0)) return;
        _inCallback = true;
        callbackCount++;
        if (mode == AttackMode.Join) {
            _tryJoin();
        } else if (mode == AttackMode.JoinWithAuth) {
            _tryJoinWithAuth();
        } else if (mode == AttackMode.CreateDirect) {
            _tryCreateDirect();
        } else if (mode == AttackMode.CreateDirectWithAuth) {
            _tryCreateDirectWithAuth();
        } else if (mode == AttackMode.JoinDirect) {
            _tryJoinDirect();
        } else if (mode == AttackMode.JoinDirectWithAuth) {
            _tryJoinDirectWithAuth();
        } else if (mode == AttackMode.Cancel) {
            _tryCancel();
        } else if (mode == AttackMode.LockPair) {
            _tryLockPair();
        } else if (mode == AttackMode.RefundMatch) {
            _tryRefundMatch();
        } else if (mode == AttackMode.Claim) {
            _tryClaim();
        }
        _inCallback = false;
    }

    function _tryJoin() internal {
        try escrow.join(attackTier, bytes32(uint256(9))) returns (uint64) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryJoinWithAuth() internal {
        bytes32 nonce = keccak256(abi.encodePacked("reenter-join", callbackCount));
        try escrow.joinWithAuthorization(
            attackTier,
            bytes32(uint256(9)),
            0,
            block.timestamp + 1 hours,
            nonce,
            27,
            bytes32(0),
            bytes32(0)
        ) returns (
            uint64
        ) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryCreateDirect() internal {
        try escrow.createDirect(attackTier, bytes32(uint256(9)), targetOpponent) returns (uint64) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryCreateDirectWithAuth() internal {
        bytes32 nonce = keccak256(abi.encodePacked("reenter-create-direct", callbackCount));
        try escrow.createDirectWithAuthorization(
            attackTier,
            bytes32(uint256(9)),
            targetOpponent,
            0,
            block.timestamp + 1 hours,
            nonce,
            27,
            bytes32(0),
            bytes32(0)
        ) returns (
            uint64
        ) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryJoinDirect() internal {
        try escrow.joinDirect(targetId, bytes32(uint256(9))) returns (uint64) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryJoinDirectWithAuth() internal {
        bytes32 nonce = keccak256(abi.encodePacked("reenter-join-direct", callbackCount));
        try escrow.joinDirectWithAuthorization(
            targetId,
            bytes32(uint256(9)),
            0,
            block.timestamp + 1 hours,
            nonce,
            27,
            bytes32(0),
            bytes32(0)
        ) returns (
            uint64
        ) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryCancel() internal {
        try escrow.cancel(targetId) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryLockPair() internal {
        try escrow.lockPair(attackTier) returns (uint64) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryRefundMatch() internal {
        try escrow.refundMatch(targetId) {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }

    function _tryClaim() internal {
        try escrow.claim() {
            nestedSucceeded = true;
        } catch (bytes memory reason) {
            lastRevert = reason;
        }
    }
}

contract EscrowTest is Test {
    struct EvilFixture {
        EvilEscrowToken evil;
        Escrow evilEscrow;
        uint64 evilTicketId;
        uint64 directTicketForEvil;
        uint64 timedOutMatchId;
    }

    MockUSDC internal usdc;
    Escrow internal escrow;

    address internal alice;
    address internal bob;
    address internal carol;
    uint256 internal carolKey;
    address internal dave;
    uint256 internal daveKey;
    address internal erin;
    uint256 internal erinKey;
    address internal fee;
    address internal owner;

    uint256 internal constant INITIAL_MINT = 200_000_000_000;
    uint256 internal constant TIER_20 = 20_000_000;
    uint256 internal constant TIER_50 = 50_000_000;
    uint256 internal constant TIER_100 = 100_000_000;
    bytes32 internal constant COMMIT_A = bytes32(uint256(0xA1));
    bytes32 internal constant COMMIT_B = bytes32(uint256(0xB2));
    bytes32 internal constant COMMIT_C = bytes32(uint256(0xC3));
    bytes32 internal constant COMMIT_D = bytes32(uint256(0xD4));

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
    event Refunded(uint64 indexed matchId, address walletNewer, address walletOlder, uint256 tier);
    event Claimed(address indexed wallet, uint256 amount);
    event Paused(address account);
    event Unpaused(address account);

    function setUp() public {
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        (carol, carolKey) = makeAddrAndKey("carol");
        (dave, daveKey) = makeAddrAndKey("dave");
        (erin, erinKey) = makeAddrAndKey("erin");
        fee = makeAddr("fee");
        owner = makeAddr("owner");

        usdc = new MockUSDC();
        escrow = new Escrow(address(usdc), fee, owner);

        usdc.mint(alice, INITIAL_MINT);
        usdc.mint(bob, INITIAL_MINT);
        usdc.mint(carol, INITIAL_MINT);
        usdc.mint(dave, INITIAL_MINT);
        usdc.mint(erin, INITIAL_MINT);

        vm.prank(alice);
        usdc.approve(address(escrow), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(escrow), type(uint256).max);
        vm.prank(carol);
        usdc.approve(address(escrow), type(uint256).max);
    }

    // -------------------------------------------------------------------------
    // Group A: Constructor, Tiers & Input Validation
    // -------------------------------------------------------------------------

    function test_constructorRejectsZeroAddresses() public {
        vm.expectRevert(Escrow.ZeroAddress.selector);
        new Escrow(address(0), fee, owner);

        vm.expectRevert(Escrow.ZeroAddress.selector);
        new Escrow(address(usdc), address(0), owner);

        vm.expectRevert(Escrow.ZeroAddress.selector);
        new Escrow(address(usdc), fee, address(0));

        assertEq(address(escrow.usdc()), address(usdc));
        assertEq(escrow.feeRecipient(), fee);
        assertEq(escrow.owner(), owner);
        assertEq(escrow.nextTicketId(), 1);
        assertEq(escrow.nextMatchId(), 1);
        assertEq(escrow.FEE_DENOM(), 1000);
        assertEq(escrow.REFUND_WINDOW(), 10 minutes);
    }

    function test_allSixValidTiersJoinLockPairAndPullExactAmount() public {
        uint256[9] memory tiers = [
            uint256(1_000_000),
            5_000_000,
            10_000_000,
            20_000_000,
            50_000_000,
            100_000_000,
            1_000_000_000,
            5_000_000_000,
            10_000_000_000
        ];

        uint256 expectedEscrowBal = 0;
        for (uint256 i = 0; i < tiers.length; i++) {
            uint256 tier = tiers[i];
            assertTrue(escrow.isValidTier(tier));

            uint256 aliceBefore = usdc.balanceOf(alice);
            uint256 bobBefore = usdc.balanceOf(bob);
            uint64 t1;
            {
                uint64 expectedT1 = escrow.nextTicketId();
                vm.expectEmit(true, true, false, true, address(escrow));
                emit Queued(expectedT1, alice, tier, COMMIT_A, 1);
                t1 = _join(alice, tier, COMMIT_A);
            }

            uint64 t2;
            {
                uint64 expectedT2 = escrow.nextTicketId();
                vm.expectEmit(true, true, false, true, address(escrow));
                emit Queued(expectedT2, bob, tier, COMMIT_B, 2);
                t2 = _join(bob, tier, COMMIT_B);
            }

            expectedEscrowBal += 2 * tier;
            assertEq(usdc.balanceOf(alice), aliceBefore - tier);
            assertEq(usdc.balanceOf(bob), bobBefore - tier);
            assertEq(usdc.balanceOf(address(escrow)), expectedEscrowBal);

            uint64 mId = escrow.lockPair(tier);
            _assertPairedMatch(mId, bob, t2, alice, t1, tier, false);
            assertEq(escrow.claimable(fee), 0);
        }
    }

    function test_invalidTierReverts() public {
        uint256[6] memory badTiers =
            [uint256(0), 2_000_000, 19_999_999, 20_000_001, 500_000_000, 10_000_000_001];
        uint256 validBefore = block.timestamp + 1 hours;

        for (uint256 i = 0; i < badTiers.length; i++) {
            uint256 bad = badTiers[i];
            assertFalse(escrow.isValidTier(bad));

            vm.prank(alice);
            vm.expectRevert(Escrow.InvalidTier.selector);
            escrow.join(bad, COMMIT_A);

            vm.prank(dave);
            vm.expectRevert(Escrow.InvalidTier.selector);
            escrow.joinWithAuthorization(
                bad, COMMIT_A, 0, validBefore, bytes32(i + 1), 27, bytes32(0), bytes32(0)
            );

            vm.prank(alice);
            vm.expectRevert(Escrow.InvalidTier.selector);
            escrow.createDirect(bad, COMMIT_A, bob);

            vm.prank(dave);
            vm.expectRevert(Escrow.InvalidTier.selector);
            escrow.createDirectWithAuthorization(
                bad, COMMIT_A, erin, 0, validBefore, bytes32(i + 100), 27, bytes32(0), bytes32(0)
            );

            vm.expectRevert(Escrow.InvalidTier.selector);
            escrow.lockPair(bad);
        }

        assertEq(escrow.nextTicketId(), 1);
    }

    function test_zeroCommitReverts() public {
        uint256 validBefore = block.timestamp + 1 hours;

        vm.prank(alice);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.join(TIER_20, bytes32(0));

        vm.prank(dave);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.joinWithAuthorization(
            TIER_20, bytes32(0), 0, validBefore, bytes32(uint256(1)), 27, bytes32(0), bytes32(0)
        );

        vm.prank(alice);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.createDirect(TIER_20, bytes32(0), bob);

        vm.prank(dave);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.createDirectWithAuthorization(
            TIER_20,
            bytes32(0),
            erin,
            0,
            validBefore,
            bytes32(uint256(2)),
            27,
            bytes32(0),
            bytes32(0)
        );

        vm.prank(alice);
        uint64 directId = escrow.createDirect(TIER_20, COMMIT_A, bob);

        vm.prank(bob);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.joinDirect(directId, bytes32(0));

        vm.prank(alice);
        uint64 directId2 = escrow.createDirect(TIER_20, COMMIT_A, erin);

        vm.prank(erin);
        vm.expectRevert(Escrow.BadCommit.selector);
        escrow.joinDirectWithAuthorization(
            directId2, bytes32(0), 0, validBefore, bytes32(uint256(3)), 27, bytes32(0), bytes32(0)
        );
    }

    function test_falseTokenAndMissingFundsRevertCleanly() public {
        FalseEscrowToken falseToken = new FalseEscrowToken();
        Escrow falseEscrow = new Escrow(address(falseToken), fee, owner);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(falseToken))
        );
        falseEscrow.join(TIER_20, COMMIT_A);
        assertEq(falseEscrow.nextTicketId(), 1);

        address broke = makeAddr("broke");
        vm.prank(broke);
        usdc.approve(address(escrow), type(uint256).max);
        vm.prank(broke);
        vm.expectRevert(MockUSDC.InsufficientBalance.selector);
        escrow.join(TIER_20, COMMIT_A);
        assertEq(escrow.nextTicketId(), 1);

        vm.prank(dave);
        vm.expectRevert(MockUSDC.InsufficientAllowance.selector);
        escrow.join(TIER_20, COMMIT_A);
        assertEq(escrow.nextTicketId(), 1);
    }

    // -------------------------------------------------------------------------
    // Group B: FIFO Queue (cancel & lockPair) & Zero-Fee Exit
    // -------------------------------------------------------------------------

    function test_cancelSingleQueuedTicketZeroFee() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);

        vm.prank(bob);
        vm.expectRevert(Escrow.NotTicketOwner.selector);
        escrow.cancel(t1);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit Cancelled(t1, alice, TIER_20);
        vm.prank(alice);
        escrow.cancel(t1);

        (uint64 head, uint64 tail,) = escrow.tierQueues(TIER_20);
        assertEq(head, 0);
        assertEq(tail, 0);
        assertEq(escrow.claimable(alice), TIER_20);
        assertEq(escrow.claimable(fee), 0);

        vm.prank(alice);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.cancel(t1);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        uint256 balBefore = usdc.balanceOf(alice);
        vm.prank(alice);
        escrow.claim();
        assertEq(usdc.balanceOf(alice), balBefore + TIER_20);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_cancelHeadPreservesLockPairOrder() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);

        vm.prank(alice);
        escrow.cancel(t1);

        uint64 expectedRefundAfter = uint64(block.timestamp + escrow.REFUND_WINDOW());
        vm.expectEmit(true, true, true, true, address(escrow));
        emit Paired(1, t3, t2, TIER_20, expectedRefundAfter);
        uint64 mId = escrow.lockPair(TIER_20);

        (, uint64 ticketNewer,,,, uint64 ticketOlder,,) = escrow.matches(mId);
        assertEq(ticketNewer, t3);
        assertEq(ticketOlder, t2);

        (uint64 head, uint64 tail,) = escrow.tierQueues(TIER_20);
        assertEq(head, 0);
        assertEq(tail, 0);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);
    }

    function test_cancelMiddlePreservesLockPairOrder() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);

        vm.prank(bob);
        escrow.cancel(t2);

        uint64 mId = escrow.lockPair(TIER_20);
        (, uint64 ticketNewer,,,, uint64 ticketOlder,,) = escrow.matches(mId);
        assertEq(ticketNewer, t3);
        assertEq(ticketOlder, t1);

        (uint64 head, uint64 tail,) = escrow.tierQueues(TIER_20);
        assertEq(head, 0);
        assertEq(tail, 0);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);
    }

    function test_cancelTailPreservesLockPairOrder() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);

        vm.prank(carol);
        escrow.cancel(t3);

        (uint64 headBefore, uint64 tailBefore,) = escrow.tierQueues(TIER_20);
        assertEq(headBefore, t1);
        assertEq(tailBefore, t2);

        uint64 mId = escrow.lockPair(TIER_20);
        (, uint64 ticketNewer,,,, uint64 ticketOlder,,) = escrow.matches(mId);
        assertEq(ticketNewer, t2);
        assertEq(ticketOlder, t1);

        uint64 t4 = _join(alice, TIER_20, COMMIT_D);
        (uint64 headAfter, uint64 tailAfter,) = escrow.tierQueues(TIER_20);
        assertEq(headAfter, t4);
        assertEq(tailAfter, t4);
    }

    function test_mixedCancelAndLockPairFourTickets() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);
        uint64 t4 = _join(alice, TIER_20, COMMIT_D);

        vm.prank(bob);
        escrow.cancel(t2);

        uint64 m1 = escrow.lockPair(TIER_20);
        (, uint64 n1,,,, uint64 o1,,) = escrow.matches(m1);
        assertEq(n1, t3);
        assertEq(o1, t1);

        (uint64 headMid, uint64 tailMid,) = escrow.tierQueues(TIER_20);
        assertEq(headMid, t4);
        assertEq(tailMid, t4);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        uint64 t5 = _join(bob, TIER_20, COMMIT_B);
        uint64 m2 = escrow.lockPair(TIER_20);
        (, uint64 n2,,,, uint64 o2,,) = escrow.matches(m2);
        assertEq(n2, t5);
        assertEq(o2, t4);
    }

    function test_lockPairRevertsWithZeroOrOneQueuedAndCannotDoublePair() public {
        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        vm.prank(carol);
        escrow.lockPair(TIER_20);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        vm.prank(alice);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.cancel(t1);

        vm.prank(bob);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.cancel(t2);

        _join(alice, TIER_20, COMMIT_A);
        _join(bob, TIER_50, COMMIT_B);
        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);
        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_50);
    }

    // -------------------------------------------------------------------------
    // Group C: refundMatch Time Window & Zero Fee
    // -------------------------------------------------------------------------

    function test_refundMatchRevertsAtOrBeforeTenMinutesAndSucceedsAfter() public {
        uint256 t0 = 1000;
        vm.warp(t0);
        uint64 expectedRefundAfter = uint64(t0 + 10 minutes);

        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit Paired(1, t2, t1, TIER_20, expectedRefundAfter);
        uint64 mId = escrow.lockPair(TIER_20);

        (,,,,,,, uint64 pairedAt) = escrow.matches(mId);
        assertEq(uint256(pairedAt), t0);

        vm.expectRevert(Escrow.TooEarly.selector);
        escrow.refundMatch(mId);

        vm.warp(t0 + 10 minutes - 1);
        vm.expectRevert(Escrow.TooEarly.selector);
        escrow.refundMatch(mId);

        vm.warp(t0 + 10 minutes);
        vm.expectRevert(Escrow.TooEarly.selector);
        escrow.refundMatch(mId);

        vm.warp(t0 + 10 minutes + 1);
        vm.expectEmit(true, false, false, true, address(escrow));
        emit Refunded(mId, bob, alice, TIER_20);
        vm.prank(carol);
        escrow.refundMatch(mId);

        assertEq(escrow.claimable(alice), TIER_20);
        assertEq(escrow.claimable(bob), TIER_20);
        assertEq(escrow.claimable(fee), 0);

        vm.expectRevert(Escrow.MatchNotPaired.selector);
        escrow.refundMatch(mId);

        vm.expectRevert(Escrow.MatchNotPaired.selector);
        escrow.refundMatch(999);

        vm.prank(alice);
        escrow.claim();
        vm.prank(bob);
        escrow.claim();

        assertEq(usdc.balanceOf(alice), INITIAL_MINT);
        assertEq(usdc.balanceOf(bob), INITIAL_MINT);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    // -------------------------------------------------------------------------
    // Group D: claim, ReentrancyGuard, and Pause / Owner Controls
    // -------------------------------------------------------------------------

    function test_doubleClaimPaysOnceAndAggregatesMultipleCredits() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(alice, TIER_20, COMMIT_B);

        vm.prank(alice);
        escrow.cancel(t1);
        vm.prank(alice);
        escrow.cancel(t2);
        assertEq(escrow.claimable(alice), 2 * TIER_20);

        uint256 balBefore = usdc.balanceOf(alice);
        vm.expectEmit(true, false, false, true, address(escrow));
        emit Claimed(alice, 2 * TIER_20);
        vm.prank(alice);
        escrow.claim();

        assertEq(usdc.balanceOf(alice), balBefore + 2 * TIER_20);
        assertEq(escrow.claimable(alice), 0);

        vm.prank(alice);
        vm.expectRevert(Escrow.NothingToClaim.selector);
        escrow.claim();
    }

    function test_reentrantTokenCannotClaimTwiceOrReenterJoin() public {
        EvilEscrowToken evil = new EvilEscrowToken();
        Escrow evilEscrow = new Escrow(address(evil), fee, owner);
        evil.setEscrow(address(evilEscrow));
        evil.setModes(
            EvilEscrowToken.AttackMode.Join,
            EvilEscrowToken.AttackMode.Claim,
            EvilEscrowToken.AttackMode.None
        );
        evil.mint(alice, 100_000_000);
        evil.mint(address(evil), 100_000_000);
        vm.prank(alice);
        evil.approve(address(evilEscrow), type(uint256).max);
        vm.prank(address(evil));
        evil.approve(address(evilEscrow), type(uint256).max);

        vm.prank(alice);
        uint64 t1 = evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(evil);
        assertEq(evilEscrow.nextTicketId(), 2);
        assertEq(evil.balanceOf(address(evilEscrow)), TIER_20);

        evil.resetResult();
        assertEq(evil.lastRevert().length, 0);

        vm.prank(alice);
        evilEscrow.cancel(t1);
        vm.prank(alice);
        evilEscrow.claim();

        _assertReentrancyBlocked(evil);
        assertEq(evil.balanceOf(alice), 100_000_000);
        assertEq(evilEscrow.claimable(alice), 0);
        assertEq(evil.balanceOf(address(evilEscrow)), 0);

        evil.resetResult();
        evil.setModes(
            EvilEscrowToken.AttackMode.None,
            EvilEscrowToken.AttackMode.Claim,
            EvilEscrowToken.AttackMode.None
        );
        vm.prank(address(evil));
        uint64 tSelf = evilEscrow.join(TIER_20, COMMIT_B);
        vm.prank(address(evil));
        evilEscrow.cancel(tSelf);
        vm.prank(address(evil));
        evilEscrow.claim();
        _assertReentrancyBlocked(evil);
        assertEq(evil.balanceOf(address(evil)), 100_000_000);
        assertEq(evilEscrow.claimable(address(evil)), 0);
    }

    function test_reentrancyFromTransferFromIntoAllEntryPoints() public {
        EvilFixture memory fx = _setupEvilFixture();

        fx.evil.setTargets(fx.evilTicketId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.Cancel,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);
        (, Escrow.TicketStatus cancelSt,,,,,,,,) = fx.evilEscrow.tickets(fx.evilTicketId);
        assertEq(uint8(cancelSt), uint8(Escrow.TicketStatus.Queued));

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.LockPair,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        uint64 matchesBefore = fx.evilEscrow.nextMatchId();
        vm.prank(carol);
        fx.evilEscrow.join(TIER_20, COMMIT_C);
        _assertReentrancyBlocked(fx.evil);
        assertEq(fx.evilEscrow.nextMatchId(), matchesBefore);

        fx.evil.setTargets(fx.timedOutMatchId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.RefundMatch,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);
        (,, Escrow.MatchStatus mSt,,,,,) = fx.evilEscrow.matches(fx.timedOutMatchId);
        assertEq(uint8(mSt), uint8(Escrow.MatchStatus.Paired));

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.CreateDirect,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        uint64 ticketsBefore = fx.evilEscrow.nextTicketId();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);
        assertEq(fx.evilEscrow.nextTicketId(), ticketsBefore + 1);

        fx.evil.setTargets(fx.directTicketForEvil, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.JoinDirect,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);
        (, Escrow.TicketStatus dirSt,,,,,,,,) = fx.evilEscrow.tickets(fx.directTicketForEvil);
        assertEq(uint8(dirSt), uint8(Escrow.TicketStatus.Queued));

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        vm.prank(address(fx.evil));
        uint64 claimSetup = fx.evilEscrow.join(TIER_20, COMMIT_D);
        vm.prank(address(fx.evil));
        fx.evilEscrow.cancel(claimSetup);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.Claim,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);
        assertEq(fx.evilEscrow.claimable(address(fx.evil)), TIER_20);

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.JoinWithAuth,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.CreateDirectWithAuth,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.JoinDirectWithAuth,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow.join(TIER_20, COMMIT_A);
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.evilTicketId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.Cancel,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(alice);
        uint64 directByAlice = fx.evilEscrow.createDirect(TIER_20, COMMIT_A, bob);
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.timedOutMatchId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.RefundMatch,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None
            );
        fx.evil.resetResult();
        vm.prank(bob);
        fx.evilEscrow.joinDirect(directByAlice, COMMIT_B);
        _assertReentrancyBlocked(fx.evil);
    }

    function test_reentrancyFromTransferIntoAllEntryPoints() public {
        EvilFixture memory fx = _setupEvilFixture();

        fx.evil.setTargets(fx.evilTicketId, bob, TIER_20);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.Cancel);
        (, Escrow.TicketStatus cancelSt,,,,,,,,) = fx.evilEscrow.tickets(fx.evilTicketId);
        assertEq(uint8(cancelSt), uint8(Escrow.TicketStatus.Queued));

        fx.evil.setTargets(fx.timedOutMatchId, bob, TIER_20);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.RefundMatch);
        (,, Escrow.MatchStatus mSt,,,,,) = fx.evilEscrow.matches(fx.timedOutMatchId);
        assertEq(uint8(mSt), uint8(Escrow.MatchStatus.Paired));

        uint64 matchesBefore = fx.evilEscrow.nextMatchId();
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.LockPair);
        assertEq(fx.evilEscrow.nextMatchId(), matchesBefore);

        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.Join);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.CreateDirect);

        fx.evil.setTargets(fx.directTicketForEvil, bob, TIER_20);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.JoinDirect);
        (, Escrow.TicketStatus dirSt,,,,,,,,) = fx.evilEscrow.tickets(fx.directTicketForEvil);
        assertEq(uint8(dirSt), uint8(Escrow.TicketStatus.Queued));

        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.JoinWithAuth);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.CreateDirectWithAuth);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.JoinDirectWithAuth);

        vm.prank(address(fx.evil));
        uint64 evilCreditTicket = fx.evilEscrow.join(TIER_20, COMMIT_D);
        vm.prank(address(fx.evil));
        fx.evilEscrow.cancel(evilCreditTicket);
        _claimWithTransferAttack(fx, EvilEscrowToken.AttackMode.Claim);
        assertEq(fx.evilEscrow.claimable(address(fx.evil)), TIER_20);
    }

    function test_reentrancyFromTransferWithAuthorizationIntoEntryPoints() public {
        EvilFixture memory fx = _setupEvilFixture();
        uint256 validBefore = block.timestamp + 1 hours;

        fx.evil.setTargets(fx.evilTicketId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.Cancel
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow
            .joinWithAuthorization(
                TIER_20, COMMIT_A, 0, validBefore, bytes32(uint256(1)), 27, bytes32(0), bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.LockPair
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow
            .joinWithAuthorization(
                TIER_20, COMMIT_A, 0, validBefore, bytes32(uint256(2)), 27, bytes32(0), bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.timedOutMatchId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.RefundMatch
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow
            .joinWithAuthorization(
                TIER_20, COMMIT_A, 0, validBefore, bytes32(uint256(3)), 27, bytes32(0), bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.directTicketForEvil, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.JoinDirect
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow
            .joinWithAuthorization(
                TIER_20, COMMIT_A, 0, validBefore, bytes32(uint256(4)), 27, bytes32(0), bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.JoinWithAuth
            );
        fx.evil.resetResult();
        vm.prank(alice);
        fx.evilEscrow
            .joinWithAuthorization(
                TIER_20, COMMIT_A, 0, validBefore, bytes32(uint256(5)), 27, bytes32(0), bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.evilTicketId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.Cancel
            );
        fx.evil.resetResult();
        vm.prank(alice);
        uint64 directAuthTicket = fx.evilEscrow
            .createDirectWithAuthorization(
                TIER_20,
                COMMIT_A,
                bob,
                0,
                validBefore,
                bytes32(uint256(6)),
                27,
                bytes32(0),
                bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);

        fx.evil.setTargets(fx.timedOutMatchId, bob, TIER_20);
        fx.evil
            .setModes(
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.None,
                EvilEscrowToken.AttackMode.RefundMatch
            );
        fx.evil.resetResult();
        vm.prank(bob);
        fx.evilEscrow
            .joinDirectWithAuthorization(
                directAuthTicket,
                COMMIT_B,
                0,
                validBefore,
                bytes32(uint256(7)),
                27,
                bytes32(0),
                bytes32(0)
            );
        _assertReentrancyBlocked(fx.evil);
    }

    function test_onlyOwnerCanPauseAndUnpause() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.pause();

        vm.expectEmit(false, false, false, true, address(escrow));
        emit Paused(owner);
        vm.prank(owner);
        escrow.pause();
        assertTrue(escrow.paused());

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.unpause();

        vm.expectEmit(false, false, false, true, address(escrow));
        emit Unpaused(owner);
        vm.prank(owner);
        escrow.unpause();
        assertFalse(escrow.paused());
    }

    function test_pauseBlocksAllJoinsAndDirectEntriesWhileCancelRefundClaimWork() public {
        uint256 t0 = 1000;
        vm.warp(t0);

        (uint64 fifoMatchId,,) = _pairTwo(TIER_20);
        uint64 cancelFifoTicket = _join(alice, TIER_20, COMMIT_A);

        vm.prank(carol);
        uint64 cancelDirectTicket = escrow.createDirect(TIER_20, COMMIT_C, bob);

        uint64 directMatchId;
        {
            vm.prank(carol);
            uint64 directCreator = escrow.createDirect(TIER_20, COMMIT_C, bob);
            vm.prank(bob);
            directMatchId = escrow.joinDirect(directCreator, COMMIT_B);
        }

        {
            uint64 bobPrior = _join(bob, TIER_20, COMMIT_B);
            vm.prank(bob);
            escrow.cancel(bobPrior);
        }

        vm.prank(owner);
        escrow.pause();

        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.join(TIER_20, COMMIT_A);

        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.createDirect(TIER_20, COMMIT_A, bob);

        vm.prank(bob);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.joinDirect(cancelDirectTicket, COMMIT_B);

        {
            bytes32 daveNonce = keccak256("paused-dave");
            uint256 validBefore = t0 + 1 hours;
            (uint8 dv, bytes32 dr, bytes32 ds) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 0, validBefore, daveNonce);

            vm.prank(dave);
            vm.expectRevert(Pausable.EnforcedPause.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, daveNonce, dv, dr, ds);
            assertFalse(usdc.authorizationState(dave, daveNonce));

            vm.prank(dave);
            vm.expectRevert(Pausable.EnforcedPause.selector);
            escrow.createDirectWithAuthorization(
                TIER_20, COMMIT_D, erin, 0, validBefore, daveNonce, dv, dr, ds
            );

            vm.prank(bob);
            vm.expectRevert(Pausable.EnforcedPause.selector);
            escrow.joinDirectWithAuthorization(
                cancelDirectTicket, COMMIT_B, 0, validBefore, daveNonce, dv, dr, ds
            );
        }

        vm.prank(alice);
        escrow.cancel(cancelFifoTicket);
        vm.prank(carol);
        escrow.cancel(cancelDirectTicket);

        vm.warp(t0 + 10 minutes + 1);
        escrow.refundMatch(fifoMatchId);
        escrow.refundMatch(directMatchId);

        vm.prank(bob);
        escrow.claim();
        vm.prank(alice);
        escrow.claim();
        vm.prank(carol);
        escrow.claim();

        vm.prank(owner);
        escrow.unpause();

        _join(alice, TIER_20, COMMIT_A);
        vm.prank(carol);
        escrow.createDirect(TIER_20, COMMIT_C, bob);
    }

    // -------------------------------------------------------------------------
    // Group E: joinWithAuthorization (EIP-3009 Integration in Escrow.sol)
    // -------------------------------------------------------------------------

    function test_joinWithAuthorizationPullsTierOnceWithoutApproval() public {
        assertEq(usdc.allowance(dave, address(escrow)), 0);

        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("dave-join-1");
        (uint8 v, bytes32 r, bytes32 s) =
            _signAuth(daveKey, dave, address(escrow), TIER_20, 0, validBefore, nonce);

        uint256 daveBefore = usdc.balanceOf(dave);
        vm.prank(dave);
        uint64 ticketId =
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nonce, v, r, s);

        assertEq(ticketId, 1);
        assertEq(usdc.balanceOf(dave), daveBefore - TIER_20);
        assertEq(usdc.balanceOf(address(escrow)), TIER_20);
        assertTrue(usdc.authorizationState(dave, nonce));
        assertEq(usdc.allowance(dave, address(escrow)), 0);

        (address wallet, Escrow.TicketStatus status, bool isDirect, uint64 qIdx,,,,,, bytes32 c) =
            escrow.tickets(ticketId);
        assertEq(wallet, dave);
        assertEq(uint8(status), uint8(Escrow.TicketStatus.Queued));
        assertFalse(isDirect);
        assertEq(qIdx, 1);
        assertEq(c, COMMIT_D);
    }

    function test_joinWithAuthorizationRejectsReplayedNonce() public {
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("dave-replay");
        (uint8 v, bytes32 r, bytes32 s) =
            _signAuth(daveKey, dave, address(escrow), TIER_20, 0, validBefore, nonce);

        vm.prank(dave);
        escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nonce, v, r, s);

        vm.prank(dave);
        vm.expectRevert(MockUSDC.AuthorizationAlreadyUsed.selector);
        escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nonce, v, r, s);
    }

    function test_joinWithAuthorizationRejectsEarlyAndExpiredTimestamps() public {
        vm.warp(1000);
        uint256 validBefore = 2000;

        {
            bytes32 nEarly1 = keccak256("early-1");
            (uint8 v1, bytes32 r1, bytes32 s1) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 1000, validBefore, nEarly1);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 1000, validBefore, nEarly1, v1, r1, s1);
        }

        {
            bytes32 nEarly2 = keccak256("early-2");
            (uint8 v2, bytes32 r2, bytes32 s2) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 1001, validBefore, nEarly2);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 1001, validBefore, nEarly2, v2, r2, s2);
        }

        {
            bytes32 nExp1 = keccak256("exp-1");
            (uint8 v3, bytes32 r3, bytes32 s3) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 0, 1000, nExp1);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, 1000, nExp1, v3, r3, s3);
        }

        {
            bytes32 nExp2 = keccak256("exp-2");
            (uint8 v4, bytes32 r4, bytes32 s4) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 0, 999, nExp2);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, 999, nExp2, v4, r4, s4);
        }
    }

    function test_joinWithAuthorizationRejectsWrongAmountRecipientOrSigner() public {
        uint256 validBefore = block.timestamp + 1 hours;

        {
            bytes32 nAmt = keccak256("wrong-amt");
            (uint8 v1, bytes32 r1, bytes32 s1) =
                _signAuth(daveKey, dave, address(escrow), TIER_50, 0, validBefore, nAmt);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nAmt, v1, r1, s1);
        }

        {
            bytes32 nTo = keccak256("wrong-to");
            (uint8 v2, bytes32 r2, bytes32 s2) =
                _signAuth(daveKey, dave, bob, TIER_20, 0, validBefore, nTo);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nTo, v2, r2, s2);
        }

        {
            bytes32 nSigner = keccak256("wrong-signer-1");
            (uint8 v3, bytes32 r3, bytes32 s3) =
                _signAuth(erinKey, dave, address(escrow), TIER_20, 0, validBefore, nSigner);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nSigner, v3, r3, s3);
        }

        {
            bytes32 nCaller = keccak256("wrong-signer-2");
            (uint8 v4, bytes32 r4, bytes32 s4) =
                _signAuth(erinKey, erin, address(escrow), TIER_20, 0, validBefore, nCaller);
            vm.prank(dave);
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            escrow.joinWithAuthorization(TIER_20, COMMIT_D, 0, validBefore, nCaller, v4, r4, s4);
        }
    }

    // -------------------------------------------------------------------------
    // Group F: R4 Direct Friend Pairing
    // -------------------------------------------------------------------------

    function test_directPairingCreatesMatchWithJoinerNewerAndCreatorOlder() public {
        uint256 aliceBefore = usdc.balanceOf(alice);
        uint256 bobBefore = usdc.balanceOf(bob);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit DirectCreated(1, alice, bob, TIER_20, COMMIT_A);
        vm.prank(alice);
        uint64 creatorTicketId = escrow.createDirect(TIER_20, COMMIT_A, bob);
        assertEq(creatorTicketId, 1);

        uint64 expectedRefundAfter = uint64(block.timestamp + escrow.REFUND_WINDOW());
        vm.expectEmit(true, true, true, true, address(escrow));
        emit DirectJoined(1, 1, 2, bob, COMMIT_B);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit Paired(1, 2, 1, TIER_20, expectedRefundAfter);
        vm.prank(bob);
        uint64 matchId = escrow.joinDirect(creatorTicketId, COMMIT_B);
        assertEq(matchId, 1);

        {
            (
                address walletNewer,
                uint64 ticketNewer,
                Escrow.MatchStatus status,
                bool isDirect,
                address walletOlder,
                uint64 ticketOlder,
                uint64 matchTier,
                uint64 pairedAt
            ) = escrow.matches(matchId);
            assertEq(walletNewer, bob);
            assertEq(ticketNewer, 2);
            assertEq(uint8(status), uint8(Escrow.MatchStatus.Paired));
            assertTrue(isDirect);
            assertEq(walletOlder, alice);
            assertEq(ticketOlder, 1);
            assertEq(uint256(matchTier), TIER_20);
            assertEq(uint256(pairedAt), block.timestamp);
        }

        assertEq(usdc.balanceOf(alice), aliceBefore - TIER_20);
        assertEq(usdc.balanceOf(bob), bobBefore - TIER_20);
        assertEq(usdc.balanceOf(address(escrow)), 2 * TIER_20);

        vm.prank(bob);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.joinDirect(creatorTicketId, COMMIT_C);
    }

    function test_directPairingRejectsThirdPartyWrongStatusAndSelfInvite() public {
        vm.prank(alice);
        vm.expectRevert(Escrow.SamePlayer.selector);
        escrow.createDirect(TIER_20, COMMIT_A, alice);

        vm.prank(alice);
        vm.expectRevert(Escrow.ZeroAddress.selector);
        escrow.createDirect(TIER_20, COMMIT_A, address(0));

        vm.prank(alice);
        uint64 directTicketId = escrow.createDirect(TIER_20, COMMIT_A, bob);

        vm.prank(carol);
        vm.expectRevert(Escrow.NotInvitedOpponent.selector);
        escrow.joinDirect(directTicketId, COMMIT_B);

        vm.prank(alice);
        vm.expectRevert(Escrow.NotInvitedOpponent.selector);
        escrow.joinDirect(directTicketId, COMMIT_B);

        uint64 publicTicketId = _join(alice, TIER_20, COMMIT_A);
        vm.prank(bob);
        vm.expectRevert(Escrow.NotDirectTicket.selector);
        escrow.joinDirect(publicTicketId, COMMIT_B);
    }

    function test_directCreateJoinCancelLeavesPublicFifoUntouched() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        {
            (uint64 h1, uint64 tail1,) = escrow.tierQueues(TIER_20);
            assertEq(h1, t1);
            assertEq(tail1, t1);
        }

        {
            vm.prank(bob);
            uint64 t2 = escrow.createDirect(TIER_20, COMMIT_B, carol);
            {
                (uint64 h2, uint64 tail2,) = escrow.tierQueues(TIER_20);
                assertEq(h2, t1);
                assertEq(tail2, t1);
            }

            vm.expectRevert(Escrow.NotEnoughTickets.selector);
            escrow.lockPair(TIER_20);

            vm.prank(carol);
            escrow.joinDirect(t2, COMMIT_C);
            {
                (uint64 h3, uint64 tail3,) = escrow.tierQueues(TIER_20);
                assertEq(h3, t1);
                assertEq(tail3, t1);
            }

            vm.expectRevert(Escrow.NotEnoughTickets.selector);
            escrow.lockPair(TIER_20);
        }

        {
            vm.prank(bob);
            uint64 t4 = escrow.createDirect(TIER_20, COMMIT_B, carol);
            vm.prank(bob);
            escrow.cancel(t4);
            (uint64 h4, uint64 tail4,) = escrow.tierQueues(TIER_20);
            assertEq(h4, t1);
            assertEq(tail4, t1);
        }

        uint64 t5 = _join(carol, TIER_20, COMMIT_C);
        uint64 fifoMatch = escrow.lockPair(TIER_20);
        {
            (, uint64 ticketNewer,,,, uint64 ticketOlder,,) = escrow.matches(fifoMatch);
            assertEq(ticketNewer, t5);
            assertEq(ticketOlder, t1);
        }
    }

    function test_directCancelAndRefundAndClaimZeroFee() public {
        vm.prank(alice);
        uint64 t1 = escrow.createDirect(TIER_20, COMMIT_A, bob);

        vm.prank(bob);
        vm.expectRevert(Escrow.NotTicketOwner.selector);
        escrow.cancel(t1);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit Cancelled(t1, alice, TIER_20);
        vm.prank(alice);
        escrow.cancel(t1);
        assertEq(escrow.claimable(alice), TIER_20);
        assertEq(escrow.claimable(fee), 0);

        vm.prank(bob);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.joinDirect(t1, COMMIT_B);

        vm.prank(alice);
        escrow.claim();
        assertEq(usdc.balanceOf(alice), INITIAL_MINT);

        uint256 t0 = 2000;
        vm.warp(t0);
        vm.prank(alice);
        uint64 t2 = escrow.createDirect(TIER_20, COMMIT_A, bob);
        vm.prank(bob);
        uint64 matchId = escrow.joinDirect(t2, COMMIT_B);

        vm.warp(t0 + 10 minutes);
        vm.expectRevert(Escrow.TooEarly.selector);
        escrow.refundMatch(matchId);

        vm.warp(t0 + 10 minutes + 1);
        escrow.refundMatch(matchId);

        assertEq(escrow.claimable(alice), TIER_20);
        assertEq(escrow.claimable(bob), TIER_20);
        assertEq(escrow.claimable(fee), 0);

        vm.prank(alice);
        escrow.claim();
        vm.prank(bob);
        escrow.claim();

        assertEq(usdc.balanceOf(alice), INITIAL_MINT);
        assertEq(usdc.balanceOf(bob), INITIAL_MINT);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_directWithAuthorizationPullsTierOnceAndRejectsWrongArgs() public {
        assertEq(usdc.allowance(dave, address(escrow)), 0);
        assertEq(usdc.allowance(erin, address(escrow)), 0);

        uint256 validBefore = block.timestamp + 1 hours;

        {
            bytes32 selfNonce = keccak256("direct-self");
            (uint8 sv, bytes32 sr, bytes32 ss) =
                _signAuth(daveKey, dave, address(escrow), TIER_50, 0, validBefore, selfNonce);
            vm.prank(dave);
            vm.expectRevert(Escrow.SamePlayer.selector);
            escrow.createDirectWithAuthorization(
                TIER_50, COMMIT_D, dave, 0, validBefore, selfNonce, sv, sr, ss
            );
            assertFalse(usdc.authorizationState(dave, selfNonce));
        }

        uint64 creatorTicketId;
        {
            bytes32 nonce1 = keccak256("direct-create-1");
            (uint8 v1, bytes32 r1, bytes32 s1) =
                _signAuth(daveKey, dave, address(escrow), TIER_50, 0, validBefore, nonce1);
            vm.prank(dave);
            creatorTicketId = escrow.createDirectWithAuthorization(
                TIER_50, COMMIT_D, erin, 0, validBefore, nonce1, v1, r1, s1
            );
            assertTrue(usdc.authorizationState(dave, nonce1));
        }

        {
            bytes32 carolNonce = keccak256("direct-carol");
            (uint8 cv, bytes32 cr, bytes32 cs) =
                _signAuth(carolKey, carol, address(escrow), TIER_50, 0, validBefore, carolNonce);
            vm.prank(carol);
            vm.expectRevert(Escrow.NotInvitedOpponent.selector);
            escrow.joinDirectWithAuthorization(
                creatorTicketId, COMMIT_C, 0, validBefore, carolNonce, cv, cr, cs
            );
            assertFalse(usdc.authorizationState(carol, carolNonce));
        }

        {
            bytes32 badAmtNonce = keccak256("direct-bad-amt");
            (uint8 bv, bytes32 br, bytes32 bs) =
                _signAuth(erinKey, erin, address(escrow), TIER_20, 0, validBefore, badAmtNonce);
            vm.prank(erin);
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            escrow.joinDirectWithAuthorization(
                creatorTicketId, COMMIT_B, 0, validBefore, badAmtNonce, bv, br, bs
            );
        }

        {
            bytes32 nonce2 = keccak256("direct-join-2");
            (uint8 v2, bytes32 r2, bytes32 s2) =
                _signAuth(erinKey, erin, address(escrow), TIER_50, 0, validBefore, nonce2);
            vm.prank(erin);
            uint64 matchId = escrow.joinDirectWithAuthorization(
                creatorTicketId, COMMIT_B, 0, validBefore, nonce2, v2, r2, s2
            );

            assertTrue(usdc.authorizationState(erin, nonce2));
            assertEq(usdc.balanceOf(address(escrow)), 2 * TIER_50);
            (
                address walletNewer,
                uint64 ticketNewer,,
                bool isDirect,
                address walletOlder,
                uint64 ticketOlder,,
            ) = escrow.matches(matchId);
            assertEq(walletNewer, erin);
            assertEq(ticketNewer, 2);
            assertTrue(isDirect);
            assertEq(walletOlder, dave);
            assertEq(ticketOlder, creatorTicketId);
        }
    }

    // -------------------------------------------------------------------------
    // Group G: Tier 5 White-Box Edge Cases, MockUSDC & Solvency Invariant
    // -------------------------------------------------------------------------

    function test_cancelRemainingHeadAfterLockPairClearsPrevAndAllowsRejoin() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);

        uint64 m1 = escrow.lockPair(TIER_20);
        _assertPairedMatch(m1, bob, t2, alice, t1, TIER_20, false);

        // Exercises Escrow.sol:331 (tickets[afterNewer].prev = 0) when t3 subsequently cancels.
        (uint64 headMid, uint64 tailMid,) = escrow.tierQueues(TIER_20);
        assertEq(headMid, t3);
        assertEq(tailMid, t3);
        (,,,,, uint64 t3Prev, uint64 t3Next,,,) = escrow.tickets(t3);
        assertEq(t3Prev, 0);
        assertEq(t3Next, 0);

        vm.prank(carol);
        escrow.cancel(t3);
        (uint64 headAfter, uint64 tailAfter,) = escrow.tierQueues(TIER_20);
        assertEq(headAfter, 0);
        assertEq(tailAfter, 0);

        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        uint64 t4 = _join(alice, TIER_20, COMMIT_A);
        uint64 t5 = _join(bob, TIER_20, COMMIT_B);
        uint64 m2 = escrow.lockPair(TIER_20);
        _assertPairedMatch(m2, bob, t5, alice, t4, TIER_20, false);
    }

    function test_twoTicketQueueCancelHeadAndTailTransitionsCleanly() public {
        // Cancel head of 2-ticket queue
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);
        vm.prank(alice);
        escrow.cancel(t1);
        (uint64 h1, uint64 tail1,) = escrow.tierQueues(TIER_20);
        assertEq(h1, t2);
        assertEq(tail1, t2);
        (,,,,, uint64 t2Prev, uint64 t2Next,,,) = escrow.tickets(t2);
        assertEq(t2Prev, 0);
        assertEq(t2Next, 0);
        vm.expectRevert(Escrow.NotEnoughTickets.selector);
        escrow.lockPair(TIER_20);

        // Cancel tail of 2-ticket queue
        uint64 t3 = _join(carol, TIER_20, COMMIT_C);
        vm.prank(carol);
        escrow.cancel(t3);
        (uint64 h2, uint64 tail2,) = escrow.tierQueues(TIER_20);
        assertEq(h2, t2);
        assertEq(tail2, t2);
        (,,,,, uint64 t2Prev2, uint64 t2Next2,,,) = escrow.tickets(t2);
        assertEq(t2Prev2, 0);
        assertEq(t2Next2, 0);
    }

    function test_lockPairWorksWhilePausedAndDrainsQueue() public {
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(bob, TIER_20, COMMIT_B);

        vm.prank(owner);
        escrow.pause();

        uint64 mId = escrow.lockPair(TIER_20);
        _assertPairedMatch(mId, bob, t2, alice, t1, TIER_20, false);

        vm.warp(block.timestamp + escrow.REFUND_WINDOW() + 1);
        escrow.refundMatch(mId);
        vm.prank(alice);
        escrow.claim();
        vm.prank(bob);
        escrow.claim();
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_directEdgeRevertsAndFifoNextQueueIndexIsolation() public {
        // Non-existent tickets revert TicketNotQueued on cancel & joinDirect*
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.cancel(0);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.cancel(999);
        vm.prank(bob);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.joinDirect(0, COMMIT_B);
        vm.prank(bob);
        vm.expectRevert(Escrow.TicketNotQueued.selector);
        escrow.joinDirect(999, COMMIT_B);

        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce0 = keccak256("t5-zero-opp");
        {
            (uint8 v0, bytes32 r0, bytes32 s0) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 0, validBefore, nonce0);
            vm.prank(dave);
            vm.expectRevert(Escrow.ZeroAddress.selector);
            escrow.createDirectWithAuthorization(
                TIER_20, COMMIT_D, address(0), 0, validBefore, nonce0, v0, r0, s0
            );
            assertFalse(usdc.authorizationState(dave, nonce0));
        }

        // Direct create/join/cancel must not advance tierQueues[tier].nextQueueIndex
        uint64 q1 = _join(alice, TIER_20, COMMIT_A);
        uint64 q2 = _join(bob, TIER_20, COMMIT_B);
        uint64 q3 = _join(carol, TIER_20, COMMIT_C);
        {
            (,, uint64 idxBefore) = escrow.tierQueues(TIER_20);
            assertEq(idxBefore, 3);
        }

        uint64 d1;
        {
            vm.prank(alice);
            d1 = escrow.createDirect(TIER_20, COMMIT_A, bob);
            vm.prank(bob);
            uint64 dMatch = escrow.joinDirect(d1, COMMIT_B);
            (, uint64 joinerTid,,,, uint64 creatorTid,,) = escrow.matches(dMatch);
            assertEq(creatorTid, d1);

            // Paired direct tickets (both creator and joiner) cannot be cancelled
            vm.prank(alice);
            vm.expectRevert(Escrow.TicketNotQueued.selector);
            escrow.cancel(creatorTid);
            vm.prank(bob);
            vm.expectRevert(Escrow.TicketNotQueued.selector);
            escrow.cancel(joinerTid);
        }

        // joinDirectWithAuthorization rejects FIFO, paired direct, & cancelled direct tickets
        {
            (uint8 v0, bytes32 r0, bytes32 s0) =
                _signAuth(daveKey, dave, address(escrow), TIER_20, 0, validBefore, nonce0);
            vm.prank(erin);
            vm.expectRevert(Escrow.NotDirectTicket.selector);
            escrow.joinDirectWithAuthorization(q1, COMMIT_D, 0, validBefore, nonce0, v0, r0, s0);

            vm.prank(erin);
            vm.expectRevert(Escrow.TicketNotQueued.selector);
            escrow.joinDirectWithAuthorization(d1, COMMIT_D, 0, validBefore, nonce0, v0, r0, s0);

            vm.prank(alice);
            uint64 d2 = escrow.createDirect(TIER_20, COMMIT_A, erin);
            vm.prank(alice);
            escrow.cancel(d2);
            // Double cancel on direct ticket reverts
            vm.prank(alice);
            vm.expectRevert(Escrow.TicketNotQueued.selector);
            escrow.cancel(d2);
            vm.prank(erin);
            vm.expectRevert(Escrow.TicketNotQueued.selector);
            escrow.joinDirectWithAuthorization(d2, COMMIT_D, 0, validBefore, nonce0, v0, r0, s0);
        }

        {
            (,, uint64 idxAfter) = escrow.tierQueues(TIER_20);
            assertEq(idxAfter, 3);
        }

        // Cancel middle FIFO ticket q2 -> q3 still pairs with q1
        vm.prank(bob);
        escrow.cancel(q2);
        uint64 fifoMatch = escrow.lockPair(TIER_20);
        _assertPairedMatch(fifoMatch, carol, q3, alice, q1, TIER_20, false);
    }

    function test_selfQueueMatchRefundAccumulatesTwiceWithoutOverwrite() public {
        uint256 t0 = 5000;
        vm.warp(t0);
        uint64 t1 = _join(alice, TIER_20, COMMIT_A);
        uint64 t2 = _join(alice, TIER_20, COMMIT_B);
        uint64 mId = escrow.lockPair(TIER_20);
        _assertPairedMatch(mId, alice, t2, alice, t1, TIER_20, false);

        vm.warp(t0 + escrow.REFUND_WINDOW() + 1);
        escrow.refundMatch(mId);
        assertEq(escrow.claimable(alice), 2 * TIER_20);

        uint256 beforeBal = usdc.balanceOf(alice);
        vm.prank(alice);
        escrow.claim();
        assertEq(usdc.balanceOf(alice), beforeBal + 2 * TIER_20);
    }

    function test_mockUsdcGuardsMalleableHighSAndBadVAndZeroAddress() public {
        vm.expectRevert(MockUSDC.ZeroAddress.selector);
        usdc.mint(address(0), 1);

        vm.prank(alice);
        vm.expectRevert(MockUSDC.ZeroAddress.selector);
        usdc.approve(address(0), 1);

        vm.prank(alice);
        vm.expectRevert(MockUSDC.ZeroAddress.selector);
        usdc.transfer(address(0), 1);

        // Finite allowance decrements cleanly
        vm.prank(dave);
        usdc.approve(address(escrow), TIER_20);
        vm.prank(dave);
        escrow.join(TIER_20, COMMIT_D);
        assertEq(usdc.allowance(dave, address(escrow)), 0);
        vm.prank(dave);
        vm.expectRevert(MockUSDC.InsufficientAllowance.selector);
        escrow.join(TIER_20, COMMIT_D);

        // Invalid v and malleable high-s rejected by MockUSDC.transferWithAuthorization
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("malleable-s");
        (uint8 v, bytes32 r, bytes32 s) =
            _signAuth(erinKey, erin, address(escrow), TIER_20, 0, validBefore, nonce);

        vm.prank(erin);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        escrow.joinWithAuthorization(TIER_20, COMMIT_A, 0, validBefore, nonce, 26, r, s);

        uint256 secp256k1N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 highS = bytes32(secp256k1N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        vm.prank(erin);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        escrow.joinWithAuthorization(TIER_20, COMMIT_A, 0, validBefore, nonce, flippedV, r, highS);
        assertFalse(usdc.authorizationState(erin, nonce));
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _join(address player, uint256 tier, bytes32 commit)
        internal
        returns (uint64 ticketId)
    {
        vm.prank(player);
        ticketId = escrow.join(tier, commit);
    }

    function _pairTwo(uint256 tier)
        internal
        returns (uint64 matchId, uint64 ticketOlder, uint64 ticketNewer)
    {
        ticketOlder = _join(alice, tier, COMMIT_A);
        ticketNewer = _join(bob, tier, COMMIT_B);
        matchId = escrow.lockPair(tier);
    }

    function _authDigest(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (bytes32) {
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
        return keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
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
        bytes32 digest = _authDigest(from, to, value, validAfter, validBefore, nonce);
        (v, r, s) = vm.sign(pk, digest);
    }

    function _assertPairedMatch(
        uint64 matchId,
        address expectedNewer,
        uint64 expectedTicketNewer,
        address expectedOlder,
        uint64 expectedTicketOlder,
        uint256 expectedTier,
        bool expectedIsDirect
    ) internal view {
        {
            (address walletNewer, uint64 ticketNewer,,,,,,) = escrow.matches(matchId);
            assertEq(walletNewer, expectedNewer);
            assertEq(ticketNewer, expectedTicketNewer);
        }
        {
            (,, Escrow.MatchStatus status, bool isDirect,,,,) = escrow.matches(matchId);
            assertEq(uint8(status), uint8(Escrow.MatchStatus.Paired));
            assertEq(isDirect, expectedIsDirect);
        }
        {
            (,,,, address walletOlder, uint64 ticketOlder,,) = escrow.matches(matchId);
            assertEq(walletOlder, expectedOlder);
            assertEq(ticketOlder, expectedTicketOlder);
        }
        {
            (,,,,,, uint64 matchTier,) = escrow.matches(matchId);
            assertEq(uint256(matchTier), expectedTier);
        }
    }

    function _setupEvilFixture() internal returns (EvilFixture memory fx) {
        vm.warp(1000);
        fx.evil = new EvilEscrowToken();
        fx.evilEscrow = new Escrow(address(fx.evil), fee, owner);
        fx.evil.setEscrow(address(fx.evilEscrow));

        fx.evil.mint(alice, 500_000_000);
        fx.evil.mint(bob, 500_000_000);
        fx.evil.mint(carol, 500_000_000);
        fx.evil.mint(address(fx.evil), 500_000_000);

        vm.prank(alice);
        fx.evil.approve(address(fx.evilEscrow), type(uint256).max);
        vm.prank(bob);
        fx.evil.approve(address(fx.evilEscrow), type(uint256).max);
        vm.prank(carol);
        fx.evil.approve(address(fx.evilEscrow), type(uint256).max);
        vm.prank(address(fx.evil));
        fx.evil.approve(address(fx.evilEscrow), type(uint256).max);

        vm.prank(address(fx.evil));
        fx.evilTicketId = fx.evilEscrow.join(TIER_20, COMMIT_A);

        vm.prank(carol);
        fx.evilEscrow.join(TIER_20, COMMIT_C);

        vm.prank(bob);
        fx.directTicketForEvil = fx.evilEscrow.createDirect(TIER_20, COMMIT_B, address(fx.evil));

        vm.prank(bob);
        fx.evilEscrow.join(TIER_50, COMMIT_B);
        vm.prank(carol);
        fx.evilEscrow.join(TIER_50, COMMIT_C);
        fx.timedOutMatchId = fx.evilEscrow.lockPair(TIER_50);
        vm.warp(1000 + 10 minutes + 1);
    }

    function _claimWithTransferAttack(EvilFixture memory fx, EvilEscrowToken.AttackMode mode)
        internal
    {
        fx.evil.setModes(EvilEscrowToken.AttackMode.None, mode, EvilEscrowToken.AttackMode.None);
        fx.evil.resetResult();
        vm.prank(alice);
        uint64 tempId = fx.evilEscrow.join(TIER_100, COMMIT_A);
        vm.prank(alice);
        fx.evilEscrow.cancel(tempId);
        assertEq(fx.evil.lastRevert().length, 0);

        vm.prank(alice);
        fx.evilEscrow.claim();
        _assertReentrancyBlocked(fx.evil);
        assertEq(fx.evilEscrow.claimable(alice), 0);
    }

    function _assertReentrancyBlocked(EvilEscrowToken targetEvil) internal view {
        assertEq(targetEvil.callbackCount(), 1);
        assertFalse(targetEvil.nestedSucceeded());
        assertEq(
            _selector(targetEvil.lastRevert()),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector
        );
    }

    function _selector(bytes memory data) internal pure returns (bytes4 out) {
        assembly {
            out := mload(add(data, 32))
        }
    }
}

contract EscrowInvariantHandler is Test {
    MockUSDC public usdc;
    Escrow public escrow;
    address[] public actors;
    uint256[6] internal _tiers = [
        uint256(20_000_000), 50_000_000, 100_000_000, 1_000_000_000, 5_000_000_000, 10_000_000_000
    ];

    uint64[] public activeFifoTickets;
    uint64[] public activeDirectTickets;
    uint64[] public activeMatches;
    uint256 public ghostLockedInTickets;
    uint256 public ghostLockedInMatches;

    constructor(MockUSDC usdc_, Escrow escrow_, address[] memory actors_) {
        usdc = usdc_;
        escrow = escrow_;
        actors = actors_;
    }

    function joinFifo(uint256 actorSeed, uint256 tierSeed, bytes32 commit) external {
        if (commit == bytes32(0)) commit = bytes32(uint256(1));
        address actor = actors[actorSeed % actors.length];
        uint256 tier = _tiers[tierSeed % _tiers.length];
        if (usdc.balanceOf(actor) < tier) return;
        vm.prank(actor);
        uint64 tId = escrow.join(tier, commit);
        activeFifoTickets.push(tId);
        ghostLockedInTickets += tier;
    }

    function createDirect(uint256 actorSeed, uint256 oppSeed, uint256 tierSeed, bytes32 commit)
        external
    {
        if (commit == bytes32(0)) commit = bytes32(uint256(2));
        address creator = actors[actorSeed % actors.length];
        address opp = actors[oppSeed % actors.length];
        if (opp == creator) opp = actors[(oppSeed + 1) % actors.length];
        uint256 tier = _tiers[tierSeed % _tiers.length];
        if (usdc.balanceOf(creator) < tier) return;
        vm.prank(creator);
        uint64 tId = escrow.createDirect(tier, commit, opp);
        activeDirectTickets.push(tId);
        ghostLockedInTickets += tier;
    }

    function joinDirect(uint256 idxSeed, bytes32 commit) external {
        if (activeDirectTickets.length == 0) return;
        if (commit == bytes32(0)) commit = bytes32(uint256(3));
        uint256 idx = idxSeed % activeDirectTickets.length;
        uint64 tId = activeDirectTickets[idx];
        (address creator, Escrow.TicketStatus st,,, address opp,,,, uint64 tier,) =
            escrow.tickets(tId);
        if (st != Escrow.TicketStatus.Queued || opp == creator) return;
        if (usdc.balanceOf(opp) < uint256(tier)) return;
        vm.prank(opp);
        uint64 mId = escrow.joinDirect(tId, commit);
        activeDirectTickets[idx] = activeDirectTickets[activeDirectTickets.length - 1];
        activeDirectTickets.pop();
        activeMatches.push(mId);
        ghostLockedInTickets -= uint256(tier);
        ghostLockedInMatches += 2 * uint256(tier);
    }

    function cancelAny(uint256 idxSeed, bool direct) external {
        uint64[] storage list = direct ? activeDirectTickets : activeFifoTickets;
        if (list.length == 0) return;
        uint256 idx = idxSeed % list.length;
        uint64 tId = list[idx];
        (address wallet, Escrow.TicketStatus st,,,,,,, uint64 tier,) = escrow.tickets(tId);
        list[idx] = list[list.length - 1];
        list.pop();
        if (st != Escrow.TicketStatus.Queued) return;
        vm.prank(wallet);
        escrow.cancel(tId);
        ghostLockedInTickets -= uint256(tier);
    }

    function lockPairTier(uint256 tierSeed) external {
        uint256 tier = _tiers[tierSeed % _tiers.length];
        (uint64 head,,) = escrow.tierQueues(tier);
        if (head == 0) return;
        (,,,,,, uint64 secondId,,,) = escrow.tickets(head);
        if (secondId == 0) return;
        uint64 mId = escrow.lockPair(tier);
        activeMatches.push(mId);
        ghostLockedInTickets -= 2 * tier;
        ghostLockedInMatches += 2 * tier;
    }

    function refundTimedOut(uint256 idxSeed) external {
        if (activeMatches.length == 0) return;
        uint256 idx = idxSeed % activeMatches.length;
        uint64 mId = activeMatches[idx];
        (,, Escrow.MatchStatus st,,,, uint64 tier, uint64 pairedAt) = escrow.matches(mId);
        if (st != Escrow.MatchStatus.Paired) return;
        if (block.timestamp <= uint256(pairedAt) + escrow.REFUND_WINDOW()) {
            vm.warp(uint256(pairedAt) + escrow.REFUND_WINDOW() + 1);
        }
        escrow.refundMatch(mId);
        activeMatches[idx] = activeMatches[activeMatches.length - 1];
        activeMatches.pop();
        ghostLockedInMatches -= 2 * uint256(tier);
    }

    function claimActor(uint256 actorSeed) external {
        address actor = actors[actorSeed % actors.length];
        if (escrow.claimable(actor) == 0) return;
        vm.prank(actor);
        escrow.claim();
    }
}

contract EscrowInvariantTest is Test {
    MockUSDC internal usdc;
    Escrow internal escrow;
    EscrowInvariantHandler internal handler;
    address[] internal actors;
    address internal fee;

    function setUp() public {
        usdc = new MockUSDC();
        fee = makeAddr("invFee");
        escrow = new Escrow(address(usdc), fee, makeAddr("invOwner"));
        for (uint256 i = 0; i < 4; i++) {
            address a = makeAddr(string.concat("invActor", vm.toString(i)));
            actors.push(a);
            usdc.mint(a, 1_000_000_000_000_000);
            vm.prank(a);
            usdc.approve(address(escrow), type(uint256).max);
        }
        handler = new EscrowInvariantHandler(usdc, escrow, actors);
        targetContract(address(handler));
    }

    function invariant_usdcSolvencyMatchesTicketsMatchesAndClaimable() public view {
        uint256 claimSum = escrow.claimable(fee);
        for (uint256 i = 0; i < actors.length; i++) {
            claimSum += escrow.claimable(actors[i]);
        }
        assertEq(
            usdc.balanceOf(address(escrow)),
            handler.ghostLockedInTickets() + handler.ghostLockedInMatches() + claimSum
        );
    }
}
