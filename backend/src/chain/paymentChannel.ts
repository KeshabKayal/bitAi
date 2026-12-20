import { ethers } from 'ethers';
import { config } from '../config';

// Minimal ABI for contracts/src/PaymentChannel.sol
export const PAYMENT_CHANNEL_ABI = [
    'function payee() view returns (address)',
    'function keeper() view returns (address)',
    'function channels(bytes32) view returns (address payer, uint64 expiresAt, bool closed, uint256 deposit, uint256 claimed)',
    'function open(uint64 duration) payable returns (bytes32)',
    'function claim(bytes32 channelId, uint256 cumulativeAmount, bytes signature)',
    'function close(bytes32 channelId, uint256 cumulativeAmount, bytes signature)',
    'function reclaim(bytes32 channelId)',
    'function voucherDigest(bytes32 channelId, uint256 cumulativeAmount) view returns (bytes32)',
    'event ChannelOpened(bytes32 indexed channelId, address indexed payer, uint256 deposit, uint64 expiresAt)',
    'event ChannelClosed(bytes32 indexed channelId, uint256 paidToPayee, uint256 refundedToPayer)',
    'event ChannelReclaimed(bytes32 indexed channelId, uint256 refundedToPayer)',
];

export const channelInterface = new ethers.Interface(PAYMENT_CHANNEL_ABI);

// EIP-712 definitions; must match PaymentChannel.sol exactly
export const VOUCHER_TYPES = {
    Voucher: [
        { name: 'channelId', type: 'bytes32' },
        { name: 'cumulativeAmount', type: 'uint256' },
    ],
};

export function voucherDomain() {
    return {
        name: 'RogueCapitalPaymentChannel',
        version: '1',
        chainId: config.chain.id,
        verifyingContract: config.channelContract,
    };
}

let provider: ethers.JsonRpcProvider | null = null;
export function getProvider(): ethers.JsonRpcProvider {
    if (!provider) {
        provider = new ethers.JsonRpcProvider(config.chain.rpcUrl, config.chain.id, { staticNetwork: true });
    }
    return provider;
}

export function channelsEnabled(): boolean {
    return ethers.isAddress(config.channelContract);
}

export function getChannelContract(): ethers.Contract {
    if (!channelsEnabled()) throw new Error('Payments are disabled: CHANNEL_CONTRACT_ADDRESS is not configured');
    return new ethers.Contract(config.channelContract, PAYMENT_CHANNEL_ABI, getProvider());
}

// The keeper only submits payer-signed vouchers; the contract bounds what it can do.
let keeper: ethers.Wallet | null = null;
export function getKeeper(): ethers.Wallet {
    if (!config.keeperPrivateKey) throw new Error('KEEPER_PRIVATE_KEY is not configured');
    if (!keeper) keeper = new ethers.Wallet(config.keeperPrivateKey, getProvider());
    return keeper;
}

export function keeperContract(): ethers.Contract {
    return new ethers.Contract(config.channelContract, PAYMENT_CHANNEL_ABI, getKeeper());
}

/** Check the configured contract, payee and keeper agree with the chain. Logs addresses only. */
export async function checkChannelSetup(): Promise<void> {
    if (!channelsEnabled()) {
        console.warn('[Chain] CHANNEL_CONTRACT_ADDRESS not set: payments disabled');
        return;
    }
    try {
        const c = getChannelContract();
        const [payee, keeperAddr] = await Promise.all([c.payee(), c.keeper()]);
        console.log(`[Chain] PaymentChannel ${config.channelContract} on chain ${config.chain.id} | payee ${payee} | keeper ${keeperAddr}`);
        if (config.platformWallet && payee.toLowerCase() !== config.platformWallet.toLowerCase()) {
            console.warn('[Chain] PLATFORM_WALLET does not match the contract payee');
        }
        if (config.keeperPrivateKey && getKeeper().address.toLowerCase() !== keeperAddr.toLowerCase()) {
            console.warn('[Chain] KEEPER_PRIVATE_KEY does not match the contract keeper: closes will revert');
        }
    } catch (error) {
        console.error('[Chain] Could not read PaymentChannel contract:', error instanceof Error ? error.message : error);
    }
}
