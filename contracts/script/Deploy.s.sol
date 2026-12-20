// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";

/// Deploys PaymentChannel with the payee (platform wallet) and keeper addresses from env:
///   PAYEE_ADDRESS=0x... KEEPER_ADDRESS=0x... forge script script/Deploy.s.sol \
///     --rpc-url base_sepolia --account <keystore-name> --broadcast
contract Deploy is Script {
    function run() external returns (PaymentChannel pc) {
        address payee = vm.envAddress("PAYEE_ADDRESS");
        address keeper = vm.envAddress("KEEPER_ADDRESS");
        vm.startBroadcast();
        pc = new PaymentChannel(payee, keeper);
        vm.stopBroadcast();
        console.log("PaymentChannel deployed at", address(pc));
        console.log("payee ", payee);
        console.log("keeper", keeper);
    }
}
