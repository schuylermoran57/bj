// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Escrow} from "../src/Escrow.sol";

/// @notice Deploys PvP Escrow to Base Sepolia (84532) or Base Mainnet (8453) against real USDC.
///         Never deploys MockUSDC and refuses to run on local Anvil (31337).
contract DeployPvpPublic is Script {
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;

    // Canonical Circle USDC addresses on Base networks.
    address public constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    address public constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    error UnsupportedChain(uint256 chainId);
    error InvalidUsdcToken(address usdc);
    error ZeroConfigAddress(string label);

    function defaultUsdcForChain(uint256 chainId) public pure returns (address) {
        if (chainId == BASE_SEPOLIA_CHAIN_ID) return BASE_SEPOLIA_USDC;
        if (chainId == BASE_MAINNET_CHAIN_ID) return BASE_MAINNET_USDC;
        revert UnsupportedChain(chainId);
    }

    function validateConfig(uint256 chainId, address usdc, address feeRecipient, address owner)
        public
        view
    {
        if (chainId != BASE_SEPOLIA_CHAIN_ID && chainId != BASE_MAINNET_CHAIN_ID) {
            revert UnsupportedChain(chainId);
        }
        if (usdc == address(0) || usdc.code.length == 0) {
            revert InvalidUsdcToken(usdc);
        }
        try IERC20Metadata(usdc).decimals() returns (uint8 dec) {
            if (dec != 6) revert InvalidUsdcToken(usdc);
        } catch {
            revert InvalidUsdcToken(usdc);
        }
        if (feeRecipient == address(0)) revert ZeroConfigAddress("FEE_RECIPIENT");
        if (owner == address(0)) revert ZeroConfigAddress("ESCROW_OWNER");
    }

    function deployConfigured(address usdc, address feeRecipient, address owner)
        public
        returns (Escrow escrow)
    {
        validateConfig(block.chainid, usdc, feeRecipient, owner);
        escrow = new Escrow(usdc, feeRecipient, owner);
        require(address(escrow.usdc()) == usdc, "DeployPvpPublic: usdc mismatch");
        require(escrow.feeRecipient() == feeRecipient, "DeployPvpPublic: feeRecipient mismatch");
        require(escrow.owner() == owner, "DeployPvpPublic: owner mismatch");
    }

    function run() external returns (Escrow escrow) {
        address usdc = vm.envOr("USDC_ADDRESS", defaultUsdcForChain(block.chainid));
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address owner = vm.envAddress("ESCROW_OWNER");
        validateConfig(block.chainid, usdc, feeRecipient, owner);

        vm.startBroadcast();
        escrow = deployConfigured(usdc, feeRecipient, owner);
        vm.stopBroadcast();

        console2.log("Chain ID", block.chainid);
        console2.log("PvP USDC", usdc);
        console2.log("PvP Escrow", address(escrow));
        console2.log("Fee Recipient", feeRecipient);
        console2.log("Escrow Owner", owner);

        string memory outPath = string.concat("broadcast/pvp-", vm.toString(block.chainid), ".json");
        string memory json = string.concat(
            '{"chainId":',
            vm.toString(block.chainid),
            ',"usdc":"',
            vm.toString(usdc),
            '","escrow":"',
            vm.toString(address(escrow)),
            '","feeRecipient":"',
            vm.toString(feeRecipient),
            '","owner":"',
            vm.toString(owner),
            '"}'
        );
        vm.writeFile(outPath, json);
    }
}
