// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract MockUSDCTest is Test {
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    uint256 internal constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    MockUSDC token;
    address alice;
    uint256 aliceKey;
    address bob;
    uint256 bobKey;
    address carol;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);

    function setUp() public {
        token = new MockUSDC();
        (alice, aliceKey) = makeAddrAndKey("alice");
        (bob, bobKey) = makeAddrAndKey("bob");
        carol = makeAddr("carol");
    }

    function test_metadata() public view {
        assertEq(token.decimals(), 6);
        assertEq(token.name(), "Mock USDC");
        assertEq(token.symbol(), "USDC");
    }

    function test_mintTransferAndAllowance() public {
        token.mint(alice, 1_000_000);
        vm.prank(alice);
        assertTrue(token.approve(bob, 400_000));
        vm.prank(bob);
        assertTrue(token.transferFrom(alice, bob, 250_000));
        assertEq(token.balanceOf(alice), 750_000);
        assertEq(token.balanceOf(bob), 250_000);
        assertEq(token.allowance(alice, bob), 150_000);
    }

    function test_maxAllowanceIsNotSpent() public {
        token.mint(alice, 10);
        vm.prank(alice);
        token.approve(bob, type(uint256).max);
        vm.prank(bob);
        token.transferFrom(alice, bob, 4);
        assertEq(token.allowance(alice, bob), type(uint256).max);
        assertEq(token.balanceOf(bob), 4);
    }

    function test_insufficientBalanceReverts() public {
        vm.expectRevert(MockUSDC.InsufficientBalance.selector);
        token.transfer(alice, 1);
    }

    function test_insufficientAllowanceReverts() public {
        token.mint(alice, 10);
        vm.prank(bob);
        vm.expectRevert(MockUSDC.InsufficientAllowance.selector);
        token.transferFrom(alice, bob, 1);
    }

    function test_mintToZeroReverts() public {
        vm.expectRevert(MockUSDC.ZeroAddress.selector);
        token.mint(address(0), 1);
    }

    function test_eip712DomainSeparatorMatchesSpec() public view {
        bytes32 expected = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("Mock USDC")),
                keccak256(bytes("2")),
                block.chainid,
                address(token)
            )
        );
        assertEq(token.version(), "2");
        assertEq(token.DOMAIN_SEPARATOR(), expected);
    }

    function test_transferWithAuthorizationSucceeds() public {
        token.mint(alice, 100_000_000);
        assertEq(token.allowance(alice, bob), 0);

        uint256 value = 20_000_000;
        uint256 validAfter = 0;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("nonce-1");

        bytes32 digest = _authDigest(alice, bob, value, validAfter, validBefore, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);

        vm.expectEmit(true, true, false, false, address(token));
        emit AuthorizationUsed(alice, nonce);
        vm.expectEmit(true, true, false, true, address(token));
        emit Transfer(alice, bob, value);

        vm.prank(carol);
        token.transferWithAuthorization(alice, bob, value, validAfter, validBefore, nonce, v, r, s);

        assertEq(token.balanceOf(alice), 80_000_000);
        assertEq(token.balanceOf(bob), 20_000_000);
        assertTrue(token.authorizationState(alice, nonce));
        assertEq(token.allowance(alice, bob), 0);
    }

    function test_transferWithAuthorizationRevertsOnReplayedNonce() public {
        token.mint(alice, 100_000_000);
        uint256 value = 20_000_000;
        uint256 validBefore = block.timestamp + 1 hours;

        {
            bytes32 nonce1 = keccak256("nonce-replay");
            bytes32 digest1 = _authDigest(alice, bob, value, 0, validBefore, nonce1);

            (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(aliceKey, digest1);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce1, v1, r1, s1);
            vm.expectRevert(MockUSDC.AuthorizationAlreadyUsed.selector);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce1, v1, r1, s1);
        }

        {
            bytes32 nonce2 = keccak256("nonce-fresh");

            bytes32 digest2 = _authDigest(alice, bob, value, 0, validBefore, nonce2);
            (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(aliceKey, digest2);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce2, v2, r2, s2);
        }

        assertEq(token.balanceOf(bob), 40_000_000);
    }

    function test_transferWithAuthorizationRevertsBeforeValidAfter() public {
        token.mint(alice, 100_000_000);
        uint256 t0 = 1000;
        vm.warp(t0);

        uint256 value = 20_000_000;
        uint256 validBefore = t0 + 1 hours;

        {
            uint256 validAfterExact = t0;
            bytes32 nonce1 = keccak256("early-exact");
            bytes32 digest1 = _authDigest(alice, bob, value, validAfterExact, validBefore, nonce1);
            (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(aliceKey, digest1);

            vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
            token.transferWithAuthorization(
                alice, bob, value, validAfterExact, validBefore, nonce1, v1, r1, s1
            );
        }

        {
            uint256 validAfterFuture = t0 + 10;
            bytes32 nonce2 = keccak256("early-future");
            bytes32 digest2 = _authDigest(alice, bob, value, validAfterFuture, validBefore, nonce2);
            (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(aliceKey, digest2);

            vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
            token.transferWithAuthorization(
                alice, bob, value, validAfterFuture, validBefore, nonce2, v2, r2, s2
            );

            vm.warp(t0 + 11);
            token.transferWithAuthorization(
                alice, bob, value, validAfterFuture, validBefore, nonce2, v2, r2, s2
            );
            assertTrue(token.authorizationState(alice, nonce2));
        }
    }

    function test_transferWithAuthorizationRevertsAtOrAfterValidBefore() public {
        token.mint(alice, 100_000_000);
        vm.warp(1000);

        uint256 value = 20_000_000;
        {
            bytes32 nonce1 = keccak256("expired-exact");
            bytes32 digest1 = _authDigest(alice, bob, value, 0, 1000, nonce1);
            (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(aliceKey, digest1);

            vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
            token.transferWithAuthorization(alice, bob, value, 0, 1000, nonce1, v1, r1, s1);
        }

        {
            bytes32 nonce2 = keccak256("expired-past");
            bytes32 digest2 = _authDigest(alice, bob, value, 0, 999, nonce2);
            (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(aliceKey, digest2);

            vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
            token.transferWithAuthorization(alice, bob, value, 0, 999, nonce2, v2, r2, s2);
        }
    }

    function test_transferWithAuthorizationRevertsOnTamperedArgsOrWrongSigner() public {
        token.mint(alice, 100_000_000);
        token.mint(carol, 100_000_000);

        uint256 value = 20_000_000;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("tamper");

        {
            uint8 v;
            bytes32 r;
            bytes32 s;
            {
                bytes32 digest = _authDigest(alice, bob, value, 0, validBefore, nonce);
                (v, r, s) = vm.sign(aliceKey, digest);
            }

            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            token.transferWithAuthorization(alice, bob, value + 1, 0, validBefore, nonce, v, r, s);

            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            token.transferWithAuthorization(alice, carol, value, 0, validBefore, nonce, v, r, s);

            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            token.transferWithAuthorization(carol, bob, value, 0, validBefore, nonce, v, r, s);

            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce, 26, r, s);

            {
                bytes32 highS = bytes32(HALF_CURVE_ORDER + 1);
                vm.expectRevert(MockUSDC.InvalidSignature.selector);
                token.transferWithAuthorization(
                    alice, bob, value, 0, validBefore, nonce, v, r, highS
                );
            }
        }

        {
            uint8 vb;
            bytes32 rb;
            bytes32 sb;
            {
                bytes32 digest = _authDigest(alice, bob, value, 0, validBefore, nonce);
                (vb, rb, sb) = vm.sign(bobKey, digest);
            }
            vm.expectRevert(MockUSDC.InvalidSignature.selector);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce, vb, rb, sb);
        }
    }

    function test_transferWithAuthorizationRevertsOnZeroToOrInsufficientBalance() public {
        uint256 value = 20_000_000;
        uint256 validBefore = block.timestamp + 1 hours;

        {
            bytes32 nonceZero = keccak256("zero-to");
            bytes32 digestZero = _authDigest(alice, address(0), value, 0, validBefore, nonceZero);
            (uint8 vz, bytes32 rz, bytes32 sz) = vm.sign(aliceKey, digestZero);

            vm.expectRevert(MockUSDC.ZeroAddress.selector);
            token.transferWithAuthorization(
                alice, address(0), value, 0, validBefore, nonceZero, vz, rz, sz
            );
            assertFalse(token.authorizationState(alice, nonceZero));
        }

        {
            token.mint(alice, 10_000_000);
            bytes32 nonceBal = keccak256("low-bal");
            bytes32 digestBal = _authDigest(alice, bob, value, 0, validBefore, nonceBal);
            (uint8 vb, bytes32 rb, bytes32 sb) = vm.sign(aliceKey, digestBal);

            vm.expectRevert(MockUSDC.InsufficientBalance.selector);
            token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonceBal, vb, rb, sb);
            assertFalse(token.authorizationState(alice, nonceBal));
        }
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
                token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
                from,
                to,
                value,
                validAfter,
                validBefore,
                nonce
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
    }
}
