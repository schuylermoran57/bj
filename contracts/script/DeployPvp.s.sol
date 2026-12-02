// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Escrow} from "../src/Escrow.sol";

/// @notice Deploys MockUSDC and PvP Escrow for local Anvil development.
contract DeployPvp is Script {
    uint256 internal constant DEFAULT_ANVIL_KEY =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address internal constant DEFAULT_FEE_RECIPIENT = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;

    function run() external {
        require(block.chainid == 31_337, "DeployPvp: local Anvil (31337) only");
        uint256 key = vm.envOr("PRIVATE_KEY", DEFAULT_ANVIL_KEY);
        address feeRecipient = vm.envOr("FEE_RECIPIENT", DEFAULT_FEE_RECIPIENT);
        address deployer = vm.addr(key);

        vm.startBroadcast(key);
        MockUSDC usdc = new MockUSDC();
        Escrow escrow = new Escrow(address(usdc), feeRecipient, deployer);
        vm.stopBroadcast();

        console2.log("PvP USDC", address(usdc));
        console2.log("PvP Escrow", address(escrow));

        string memory json = string.concat(
            '{"chainId":',
            vm.toString(block.chainid),
            ',"usdc":"',
            vm.toString(address(usdc)),
            '","escrow":"',
            vm.toString(address(escrow)),
            '","feeRecipient":"',
            vm.toString(feeRecipient),
            '","owner":"',
            vm.toString(deployer),
            '"}'
        );
        vm.writeFile("broadcast/pvp-local.json", json);
    }
}
