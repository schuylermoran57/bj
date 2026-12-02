// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Escrow} from "../src/Escrow.sol";

/// @notice Minimal ERC-1271 smart wallet that validates either raw 65-byte ECDSA
///         or a 97-byte wrapped payload (`abi.encode(bytes32 salt, bytes sig65)`).
contract MockSmartWallet is IERC1271 {
    address public immutable signer;
    bool public forceBadMagic;
    bool public forceRevert;

    constructor(address signer_) {
        signer = signer_;
    }

    function setBehavior(bool badMagic_, bool revert_) external {
        forceBadMagic = badMagic_;
        forceRevert = revert_;
    }

    function approveToken(MockUSDC usdc, address spender, uint256 amount) external {
        usdc.approve(spender, amount);
    }

    function joinEscrow(Escrow escrow, uint256 tier, bytes32 commit) external returns (uint64) {
        return escrow.join(tier, commit);
    }

    function claimEscrow(Escrow escrow) external {
        escrow.claim();
    }

    function isValidSignature(bytes32 hash, bytes memory signature)
        external
        view
        override
        returns (bytes4)
    {
        if (forceRevert) revert("wallet rejected");
        if (forceBadMagic) return 0xffffffff;

        bytes memory rawSig = signature;
        if (signature.length > 65) {
            (, rawSig) = abi.decode(signature, (bytes32, bytes));
        }

        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, rawSig);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }
}

contract Erc1271Test is Test {
    MockUSDC internal usdc;
    Escrow internal escrow;

    address internal feeRecipient = makeAddr("feeRecipient");
    uint256 internal ownerKeyA = 0xA11CE;
    uint256 internal ownerKeyB = 0xB0B;
    address internal eoaB;

    MockSmartWallet internal smartA;
    MockSmartWallet internal smartB;

    function setUp() public {
        usdc = new MockUSDC();
        escrow = new Escrow(address(usdc), feeRecipient, address(this));
        eoaB = vm.addr(ownerKeyB);

        smartA = new MockSmartWallet(vm.addr(ownerKeyA));
        smartB = new MockSmartWallet(vm.addr(ownerKeyB));

        usdc.mint(address(smartA), 1_000_000_000);
        usdc.mint(address(smartB), 1_000_000_000);
        usdc.mint(eoaB, 1_000_000_000);

        smartA.approveToken(usdc, address(escrow), type(uint256).max);
        smartB.approveToken(usdc, address(escrow), type(uint256).max);
        vm.prank(eoaB);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function _signReveal(uint256 key, uint64 ticketId) internal view returns (bytes memory) {
        string memory msgStr = string.concat(
            "freebj:pvp:seed:",
            Strings.toString(block.chainid),
            ":",
            Strings.toHexString(address(escrow)),
            ":",
            Strings.toString(uint256(ticketId))
        );
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(bytes(msgStr));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signActionRaw(
        uint256 key,
        uint64 matchId,
        uint32 nonce,
        uint8 seat,
        uint8 kind,
        bytes32 visibleHash
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                escrow.ACTION_DOMAIN(),
                block.chainid,
                address(escrow),
                uint256(matchId),
                nonce,
                seat,
                kind,
                visibleHash
            )
        );
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(structHash);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _initialVisibleHash(uint64 matchId, bytes memory sigNewer, bytes memory sigOlder)
        internal
        pure
        returns (bytes32 visibleHash, bool dealerNatural)
    {
        uint16[312] memory shoe;
        for (uint256 i = 0; i < 312; i++) {
            shoe[i] = uint16(i);
        }
        bytes32 cursor = keccak256(abi.encodePacked(sigNewer, sigOlder, uint256(matchId)));
        for (uint256 idx = 311; idx > 0; idx--) {
            uint256 swap = uint256(cursor) % (idx + 1);
            uint16 tmp = shoe[idx];
            shoe[idx] = shoe[swap];
            shoe[swap] = tmp;
            cursor = keccak256(abi.encodePacked(cursor));
        }
        uint16 s0c1 = shoe[311];
        uint16 s1c1 = shoe[310];
        uint16 dUp = shoe[309];
        uint16 s0c2 = shoe[308];
        uint16 s1c2 = shoe[307];
        uint16 dHole = shoe[306];

        uint8 dTotal = _cardVal(dUp) + _cardVal(dHole);
        dealerNatural = (dTotal == 21);

        bytes memory packed = new bytes(10);
        uint16[5] memory vis = [s0c1, s1c1, dUp, s0c2, s1c2];
        for (uint256 i = 0; i < 5; i++) {
            packed[i * 2] = bytes1(uint8(vis[i] >> 8));
            packed[i * 2 + 1] = bytes1(uint8(vis[i]));
        }
        visibleHash = keccak256(packed);
    }

    function _cardVal(uint16 cardId) internal pure returns (uint8) {
        uint256 r = uint256(cardId) % 13;
        if (r == 0) return 11;
        if (r >= 9) return 10;
        return uint8(r + 1);
    }

    function _pairSmartVsEoa()
        internal
        returns (
            uint64 matchId,
            bytes memory sigNewer,
            bytes memory sigOlder,
            bytes32 visHash,
            bool dealerNatural
        )
    {
        // Older ticket = EOA B (seat 1), Newer ticket = smartA (seat 0)
        uint256 tier = escrow.TIER_20();
        uint64 tOlder = escrow.nextTicketId();
        sigOlder = _signReveal(ownerKeyB, tOlder);
        vm.prank(eoaB);
        escrow.join(tier, keccak256(sigOlder));

        uint64 tNewer = escrow.nextTicketId();
        sigNewer = _signReveal(ownerKeyA, tNewer);
        smartA.joinEscrow(escrow, tier, keccak256(sigNewer));

        matchId = escrow.lockPair(tier);
        (visHash, dealerNatural) = _initialVisibleHash(matchId, sigNewer, sigOlder);
    }

    function test_smartWalletSettlesWithWrappedErc1271ActionSigAndClaims() public {
        (
            uint64 matchId,
            bytes memory sigNewer,
            bytes memory sigOlder,
            bytes32 visHash,
            bool dealerNatural
        ) = _pairSmartVsEoa();

        Escrow.Action[] memory actions;
        if (dealerNatural) {
            actions = new Escrow.Action[](0);
        } else {
            actions = new Escrow.Action[](2);
            // Seat 0 (smartA) signs with >65-byte wrapped ERC-1271 payload
            bytes memory raw0 = _signActionRaw(ownerKeyA, matchId, 0, 0, 0, visHash);
            bytes memory wrapped0 = abi.encode(keccak256("webauthn-wrapper"), raw0);
            assertGt(wrapped0.length, 65);
            actions[0] = Escrow.Action({seat: 0, kind: 0, sig: wrapped0});

            // Seat 1 (EOA B) signs with standard 65-byte ECDSA
            bytes memory raw1 = _signActionRaw(ownerKeyB, matchId, 1, 1, 0, visHash);
            actions[1] = Escrow.Action({seat: 1, kind: 0, sig: raw1});
        }

        escrow.settle(matchId, sigNewer, sigOlder, actions);
        (,, Escrow.MatchStatus status,,,,,) = escrow.matches(matchId);
        assertEq(uint8(status), uint8(Escrow.MatchStatus.Settled));

        // Ensure winner or both on push can claim cleanly
        if (escrow.claimable(address(smartA)) > 0) {
            uint256 beforeBal = usdc.balanceOf(address(smartA));
            uint256 owed = escrow.claimable(address(smartA));
            smartA.claimEscrow(escrow);
            assertEq(usdc.balanceOf(address(smartA)), beforeBal + owed);
        }
    }

    function test_twoSmartWalletsSettleHeadToHead() public {
        uint64 tOlder = escrow.nextTicketId();
        bytes memory sigOlder = _signReveal(ownerKeyB, tOlder);
        smartB.joinEscrow(escrow, escrow.TIER_50(), keccak256(sigOlder));

        uint64 tNewer = escrow.nextTicketId();
        bytes memory sigNewer = _signReveal(ownerKeyA, tNewer);
        smartA.joinEscrow(escrow, escrow.TIER_50(), keccak256(sigNewer));

        uint64 matchId = escrow.lockPair(escrow.TIER_50());
        (bytes32 visHash, bool dealerNatural) = _initialVisibleHash(matchId, sigNewer, sigOlder);

        Escrow.Action[] memory actions;
        if (dealerNatural) {
            actions = new Escrow.Action[](0);
        } else {
            actions = new Escrow.Action[](2);
            actions[0] = Escrow.Action({
                seat: 0,
                kind: 0,
                sig: abi.encode(
                    bytes32(uint256(1)), _signActionRaw(ownerKeyA, matchId, 0, 0, 0, visHash)
                )
            });
            actions[1] = Escrow.Action({
                seat: 1,
                kind: 0,
                sig: abi.encode(
                    bytes32(uint256(2)), _signActionRaw(ownerKeyB, matchId, 1, 1, 0, visHash)
                )
            });
        }

        escrow.settle(matchId, sigNewer, sigOlder, actions);
        (,, Escrow.MatchStatus status,,,,,) = escrow.matches(matchId);
        assertEq(uint8(status), uint8(Escrow.MatchStatus.Settled));
    }

    function test_smartWalletBadMagicOrRevertFailsActionAndReveal() public {
        (
            uint64 matchId,
            bytes memory sigNewer,
            bytes memory sigOlder,
            bytes32 visHash,
            bool dealerNatural
        ) = _pairSmartVsEoa();

        // 1. Bad magic rejects reveal with BadReveal
        smartA.setBehavior(true, false);
        vm.expectRevert(Escrow.BadReveal.selector);
        escrow.settle(matchId, sigNewer, sigOlder, new Escrow.Action[](0));

        // 2. Reverting wallet rejects reveal with BadReveal
        smartA.setBehavior(false, true);
        vm.expectRevert(Escrow.BadReveal.selector);
        escrow.settle(matchId, sigNewer, sigOlder, new Escrow.Action[](0));

        // 3. Valid reveal, wrong signer inside wrapped ERC-1271 action fails with BadActionSig
        smartA.setBehavior(false, false);
        if (!dealerNatural) {
            Escrow.Action[] memory actions = new Escrow.Action[](2);
            // Signed by ownerKeyB instead of smartA's ownerKeyA
            bytes memory wrongRaw = _signActionRaw(ownerKeyB, matchId, 0, 0, 0, visHash);
            actions[0] =
                Escrow.Action({seat: 0, kind: 0, sig: abi.encode(bytes32("tampered"), wrongRaw)});
            actions[1] = Escrow.Action({
                seat: 1, kind: 0, sig: _signActionRaw(ownerKeyB, matchId, 1, 1, 0, visHash)
            });

            vm.expectRevert(Escrow.BadActionSig.selector);
            escrow.settle(matchId, sigNewer, sigOlder, actions);
        }
    }
}
