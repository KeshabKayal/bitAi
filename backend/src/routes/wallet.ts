import { Router, Request, Response } from 'express';
import { WalletService } from '../services/WalletService';
import { YellowService } from '../services/YellowService';
import { config } from '../config';

const router = Router();

// GET /api/wallet/platform-config - Get platform configuration for frontend
router.get('/platform-config', (req: Request, res: Response) => {
    res.json({
        success: true,
        data: {
            platformWallet: config.platformWallet,
            chainId: config.baseSepolia.chainId,
        }
    });
});

// POST /api/wallet/connect - Verify wallet ownership
router.post('/connect', async (req: Request, res: Response) => {
    try {
        const { address, signature, message } = req.body;

        if (!address || !signature || !message) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: address, signature, message',
            });
        }

        const verification = await WalletService.verifyWalletSignature(address, signature, message);

        if (!verification.verified) {
            return res.status(401).json({
                success: false,
                error: verification.error || 'Signature verification failed',
            });
        }

        // Get balances after verification
        const balances = await WalletService.getBalances(address);

        res.json({
            success: true,
            data: {
                address,
                verified: true,
                balances: {
                    eth: balances.eth,
                    ethWei: balances.ethWei,
                },
            },
        });
    } catch (error) {
        console.error('[Wallet Route] Connect error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to connect wallet',
        });
    }
});

// GET /api/wallet/:address/balance - Get wallet balances
router.get('/:address/balance', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;

        const balances = await WalletService.getBalances(address);

        res.json({
            success: true,
            data: balances,
        });
    } catch (error) {
        console.error('[Wallet Route] Balance error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch balance',
        });
    }
});

// POST /api/wallet/:address/deposit - Record ETH deposit
router.post('/:address/deposit', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;
        const { amount, txHash, token = 'ETH' } = req.body;

        if (!amount || !txHash) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: amount, txHash',
            });
        }

        const deposit = await WalletService.trackDeposit(address, amount, txHash, token);

        res.json({
            success: true,
            data: {
                depositId: deposit.id,
                amount: deposit.amount,
                txHash: deposit.txHash,
                confirmed: deposit.confirmed,
                timestamp: deposit.timestamp,
            },
        });
    } catch (error) {
        console.error('[Wallet Route] Deposit error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to record deposit',
        });
    }
});

// GET /api/wallet/:address/channels - Get active Yellow channels
router.get('/:address/channels', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;

        const channels = await WalletService.getUserChannels(address);

        res.json({
            success: true,
            data: {
                address,
                channels,
                count: channels.length,
            },
        });
    } catch (error) {
        console.error('[Wallet Route] Channels error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch channels',
        });
    }
});

// POST /api/wallet/:address/fund-channel - Create/fund Yellow channel
router.post('/:address/fund-channel', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;
        const { amount, partnerAddress } = req.body;

        if (!amount) {
            return res.status(400).json({
                success: false,
                error: 'Missing required field: amount',
            });
        }

        const channel = await WalletService.fundChannel(address, amount, partnerAddress);

        res.json({
            success: true,
            data: channel,
        });
    } catch (error) {
        console.error('[Wallet Route] Fund channel error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fund channel',
        });
    }
});

// GET /api/wallet/:address/deposits - Get deposit history
router.get('/:address/deposits', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;

        const deposits = WalletService.getDeposits(address);

        res.json({
            success: true,
            data: {
                address,
                deposits,
                count: deposits.length,
            },
        });
    } catch (error) {
        console.error('[Wallet Route] Deposits error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch deposits',
        });
    }
});

// GET /api/wallet/:address/spending - Get spending summary
router.get('/:address/spending', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;

        // Get user channels
        const channels = await WalletService.getUserChannels(address);

        // Calculate spending from channel balances
        let totalSpent = 0;
        const channelSummaries = [];

        for (const channel of channels) {
            const fullChannel = await YellowService.getChannel(channel.channelId);
            if (fullChannel) {
                // Calculate how much was spent (difference from initial balance)
                const isAgentA = fullChannel.agentA.toLowerCase() === address.toLowerCase();
                const currentBalance = isAgentA ? fullChannel.balanceA : fullChannel.balanceB;

                channelSummaries.push({
                    channelId: channel.channelId,
                    partnerAddress: isAgentA ? fullChannel.agentB : fullChannel.agentA,
                    currentBalance: currentBalance.toString(),
                    status: fullChannel.status,
                    transactionCount: fullChannel.nonce,
                });
            }
        }

        // Get transactions to calculate per-service spending
        const transactions = await YellowService.getTransactions();
        const userTransactions = transactions.filter(
            tx => tx.from.toLowerCase() === address.toLowerCase()
        );

        totalSpent = userTransactions.reduce((sum, tx) => sum + tx.amount, 0);

        res.json({
            success: true,
            data: {
                address,
                totalSpentWei: totalSpent.toString(),
                totalSpentEth: (totalSpent / 1e18).toFixed(6),
                transactionCount: userTransactions.length,
                channels: channelSummaries,
                recentTransactions: userTransactions.slice(-10),
            },
        });
    } catch (error) {
        console.error('[Wallet Route] Spending error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to get spending summary',
        });
    }
});

// GET /api/wallet/:address - Get wallet info
router.get('/:address', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;

        const walletInfo = WalletService.getWalletInfo(address);

        if (!walletInfo) {
            return res.status(404).json({
                success: false,
                error: 'Wallet not found',
            });
        }

        res.json({
            success: true,
            data: walletInfo,
        });
    } catch (error) {
        console.error('[Wallet Route] Wallet info error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch wallet info',
        });
    }
});

export default router;
