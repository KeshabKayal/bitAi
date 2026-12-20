import { ethers } from 'ethers';
import { config } from '../config';

// In-memory wallet tracking
interface WalletInfo {
    address: string;
    verified: boolean;
    registeredAt: Date;
    lastSeen: Date;
}

const wallets: Map<string, WalletInfo> = new Map();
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

    // Get native ETH balance on the configured chain
    static async getBalances(address: string): Promise<{
        address: string;
        eth: string;
        ethWei: string;
    }> {
        try {
            const provider = new ethers.JsonRpcProvider(config.chain.rpcUrl);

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

    // Get wallet info
    static getWalletInfo(address: string): WalletInfo | null {
        return wallets.get(address.toLowerCase()) || null;
    }

    // Get all registered wallets
    static getAllWallets(): WalletInfo[] {
        return Array.from(wallets.values());
    }
}
