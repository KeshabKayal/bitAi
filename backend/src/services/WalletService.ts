import { ethers } from 'ethers';
import { config } from '../config';
import { ChannelService } from './ChannelService';

// In-memory wallet tracking
interface WalletInfo {
    address: string;
    verified: boolean;
    registeredAt: Date;
    lastSeen: Date;
}

interface DepositRecord {
    id: string;
    walletAddress: string;
    amount: string;
    txHash: string;
    token: string;
    timestamp: Date;
    confirmed: boolean;
}

const wallets: Map<string, WalletInfo> = new Map();
const deposits: DepositRecord[] = [];
// Deposit tx hashes already used to open a channel (prevents replaying one deposit)
const usedDepositTxs: Set<string> = new Set();

export class WalletService {
    // Verify wallet ownership via signature
    static async verifyWalletSignature(
        address: string,
        signature: string,
        message: string
    ): Promise<{ verified: boolean; error?: string }> {
        try {
            const recoveredAddress = ethers.verifyMessage(message, signature);

            if (recoveredAddress.toLowerCase() !== address.toLowerCase()) {
                return { verified: false, error: 'Signature verification failed' };
            }

            // Register/update wallet
            const existing = wallets.get(address.toLowerCase());
            if (existing) {
                existing.verified = true;
                existing.lastSeen = new Date();
            } else {
                wallets.set(address.toLowerCase(), {
                    address: address.toLowerCase(),
                    verified: true,
                    registeredAt: new Date(),
                    lastSeen: new Date(),
                });
            }

            console.log(`[Wallet] Verified wallet: ${address}`);
            return { verified: true };
        } catch (error) {
            console.error('[Wallet] Signature verification error:', error);
            return {
                verified: false,
                error: error instanceof Error ? error.message : 'Verification failed'
            };
        }
    }

    // Get ETH balance on Base Sepolia
    static async getBalances(address: string): Promise<{
        address: string;
        eth: string;
        ethWei: string;
    }> {
        try {
            const provider = new ethers.JsonRpcProvider(config.baseSepolia.rpcUrl);

            // Get ETH balance
            const ethBalance = await provider.getBalance(address);
            const ethFormatted = ethers.formatEther(ethBalance);

            console.log(`[Wallet] Balance for ${address}: ${ethFormatted} ETH`);

            return {
                address,
                eth: ethFormatted,
                ethWei: ethBalance.toString(),
            };
        } catch (error) {
            console.error('[Wallet] Error fetching balances:', error);
            throw new Error('Failed to fetch balances');
        }
    }

    // Track ETH deposit
    static async trackDeposit(
        walletAddress: string,
        amount: string,
        txHash: string,
        token: string = 'ETH'
    ): Promise<DepositRecord> {
        const deposit: DepositRecord = {
            id: `dep-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
            walletAddress: walletAddress.toLowerCase(),
            amount,
            txHash,
            token,
            timestamp: new Date(),
            confirmed: true, // In production, verify on-chain
        };

        deposits.push(deposit);
        console.log(`[Wallet] Tracked deposit: ${amount} ${token} for ${walletAddress}`);

        return deposit;
    }

    // Get all payment channels for a user
    static async getUserChannels(userAddress: string) {
        const sessions = await ChannelService.getUserSessions(userAddress);

        const channelsWithBalance = await Promise.all(
            sessions.map(async (session) => {
                const channel = await ChannelService.getChannel(session.channelId);

                // Skip sessions where channel no longer exists (e.g., after server restart)
                if (!channel) {
                    return null;
                }

                const isAgentA = channel.agentA?.toLowerCase() === userAddress.toLowerCase();
                const balance = isAgentA ? channel.balanceA : channel.balanceB;

                return {
                    sessionId: session.sessionId,
                    channelId: session.channelId,
                    userAddress: session.userAddress,
                    partnerAddress: session.partnerAddress,
                    status: channel.status || session.status,
                    balance,
                };
            })
        );

        // Filter out null entries (stale sessions)
        return channelsWithBalance.filter((ch) => ch !== null);
    }

    // Verify a deposit on Base Sepolia, then open a channel funded with exactly that amount.
    static async fundChannelFromDeposit(
        userAddress: string,
        txHash: string
    ): Promise<{
        sessionId: string;
        channelId: string;
        userBalance: string;
        status: string;
    }> {
        if (!config.platformWallet) {
            throw new Error('Deposits are disabled: PLATFORM_WALLET is not configured');
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
            throw new Error('Invalid transaction hash');
        }
        const hashKey = txHash.toLowerCase();
        if (usedDepositTxs.has(hashKey) || await ChannelService.isDepositUsed(hashKey)) {
            throw new Error('This deposit has already been used to open a channel');
        }

        const provider = new ethers.JsonRpcProvider(config.baseSepolia.rpcUrl);
        // The tx may take a few seconds to reach the RPC node after MetaMask broadcasts it
        let tx: ethers.TransactionResponse | null = null;
        for (let attempt = 0; attempt < 8 && !tx; attempt++) {
            tx = await provider.getTransaction(txHash);
            if (!tx) await new Promise((r) => setTimeout(r, 2000));
        }
        if (!tx) throw new Error('Deposit transaction not found on Base Sepolia');
        const receipt = await provider.waitForTransaction(txHash, 1, 90_000);
        if (!receipt) throw new Error('Deposit transaction was not confirmed in time');
        if (receipt.status !== 1) throw new Error('Deposit transaction failed');
        if (tx.chainId !== BigInt(config.baseSepolia.chainId)) throw new Error('Deposit is not on Base Sepolia');
        if (tx.from.toLowerCase() !== userAddress.toLowerCase()) throw new Error('Deposit was not sent by this wallet');
        if (!tx.to || tx.to.toLowerCase() !== config.platformWallet.toLowerCase()) {
            throw new Error('Deposit was not sent to the platform wallet');
        }
        if (tx.value <= 0n) throw new Error('Deposit has zero value');

        usedDepositTxs.add(hashKey);
        const weiAmount = tx.value.toString();

        await this.trackDeposit(userAddress, weiAmount, txHash, 'ETH');

        const { sessionId, channelId } = await ChannelService.createSession(
            userAddress,
            config.platformWallet,
            weiAmount,
            '0',
            hashKey
        );

        console.log(`[Wallet] Verified deposit ${txHash.slice(0, 10)}... (${ethers.formatEther(tx.value)} ETH), opened channel ${channelId.slice(0, 10)}...`);

        return { sessionId, channelId, userBalance: weiAmount, status: 'open' };
    }


    // Get wallet info
    static getWalletInfo(address: string): WalletInfo | null {
        return wallets.get(address.toLowerCase()) || null;
    }

    // Get deposits for wallet
    static getDeposits(walletAddress: string): DepositRecord[] {
        return deposits.filter(d => d.walletAddress.toLowerCase() === walletAddress.toLowerCase());
    }

    // Get all registered wallets
    static getAllWallets(): WalletInfo[] {
        return Array.from(wallets.values());
    }
}
