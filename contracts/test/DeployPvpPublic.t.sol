// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployPvpPublic} from "../script/DeployPvpPublic.s.sol";
import {Escrow} from "../src/Escrow.sol";

contract SixDecimalToken {
    function decimals() external pure returns (uint8) {
        return 6;
    }
}

contract EighteenDecimalToken {
    function decimals() external pure returns (uint8) {
        return 18;
    }
}

contract DeployPvpPublicTest is Test {
    DeployPvpPublic internal script;
    address internal feeRecipient = makeAddr("feeRecipient");
    address internal safeOwner = makeAddr("safeMultisigOwner");

    function setUp() public {
        script = new DeployPvpPublic();
    }

    function test_rejectsAnvilAndUnsupportedChains() public {
        SixDecimalToken token = new SixDecimalToken();
        vm.chainId(31_337);
        vm.expectRevert(
            abi.encodeWithSelector(DeployPvpPublic.UnsupportedChain.selector, uint256(31_337))
        );
        script.validateConfig(block.chainid, address(token), feeRecipient, safeOwner);

        vm.chainId(1);
        vm.expectRevert(
            abi.encodeWithSelector(DeployPvpPublic.UnsupportedChain.selector, uint256(1))
        );
        script.defaultUsdcForChain(1);
    }

    function test_rejectsInvalidUsdcOrZeroAddresses() public {
        vm.chainId(script.BASE_SEPOLIA_CHAIN_ID());

        // EOA with no bytecode
        address eoa = makeAddr("notAContract");
        vm.expectRevert(abi.encodeWithSelector(DeployPvpPublic.InvalidUsdcToken.selector, eoa));
        script.validateConfig(block.chainid, eoa, feeRecipient, safeOwner);

        // Wrong decimals (18 instead of 6)
        EighteenDecimalToken badDec = new EighteenDecimalToken();
        vm.expectRevert(
            abi.encodeWithSelector(DeployPvpPublic.InvalidUsdcToken.selector, address(badDec))
        );
        script.validateConfig(block.chainid, address(badDec), feeRecipient, safeOwner);

        // Zero feeRecipient or zero owner
        SixDecimalToken good = new SixDecimalToken();
        vm.expectRevert(
            abi.encodeWithSelector(DeployPvpPublic.ZeroConfigAddress.selector, "FEE_RECIPIENT")
        );
        script.validateConfig(block.chainid, address(good), address(0), safeOwner);

        vm.expectRevert(
            abi.encodeWithSelector(DeployPvpPublic.ZeroConfigAddress.selector, "ESCROW_OWNER")
        );
        script.validateConfig(block.chainid, address(good), feeRecipient, address(0));
    }

    function test_deploysOnBaseSepoliaAndBaseMainnetWithCanonicalUsdc() public {
        SixDecimalToken impl = new SixDecimalToken();

        // Base Sepolia (84532)
        vm.chainId(script.BASE_SEPOLIA_CHAIN_ID());
        address sepoliaUsdc = script.defaultUsdcForChain(block.chainid);
        vm.etch(sepoliaUsdc, address(impl).code);
        Escrow sepoliaEscrow = script.deployConfigured(sepoliaUsdc, feeRecipient, safeOwner);
        assertEq(address(sepoliaEscrow.usdc()), sepoliaUsdc);
        assertEq(sepoliaEscrow.feeRecipient(), feeRecipient);
        assertEq(sepoliaEscrow.owner(), safeOwner);

        // Base Mainnet (8453)
        vm.chainId(script.BASE_MAINNET_CHAIN_ID());
        address mainnetUsdc = script.defaultUsdcForChain(block.chainid);
        vm.etch(mainnetUsdc, address(impl).code);
        Escrow mainnetEscrow = script.deployConfigured(mainnetUsdc, feeRecipient, safeOwner);
        assertEq(address(mainnetEscrow.usdc()), mainnetUsdc);
        assertEq(mainnetEscrow.feeRecipient(), feeRecipient);
        assertEq(mainnetEscrow.owner(), safeOwner);
    }
}
