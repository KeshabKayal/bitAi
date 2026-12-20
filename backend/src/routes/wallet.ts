import { Router, Request, Response } from 'express';
import { WalletService } from '../services/WalletService';
import { ChannelService } from '../services/ChannelService';
import { config } from '../config';
import { channelsEnabled } from '../chain/paymentChannel';

const router = Router();

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

// GET /api/wallet/platform-config - Chain and contract settings for the frontend
router.get('/platform-config', (_req: Request, res: Response) => {
    res.json({
        success: true,
        data: {
            platformWallet: config.platformWallet,
            chainId: config.chain.id,
            chainName: config.chain.name,
            rpcUrl: config.chain.publicRpcUrl,
            explorer: config.chain.explorer,
            channelContract: config.channelContract,
            channelDurationSeconds: config.channelDurationSeconds,
            paymentsEnabled: channelsEnabled(),
        },
    });
});

// POST /api/wallet/connect - Verify wallet ownership with a signed message
router.post('/connect', async (req: Request, res: Response) => {
    try {
        const { address, signature, message } = req.body;
        if (!address || !signature || !message) {
            return res.status(400).json({ success: false, error: 'Missing required fields: address, signature, message' });
        }

        const verification = await WalletService.verifyWalletSignature(address, signature, message);
        if (!verification.verified) {
            return res.status(401).json({ success: false, error: verification.error || 'Signature verification failed' });
        }

        const balances = await WalletService.getBalances(address);
        res.json({
            success: true,
            data: { address, verified: true, balances: { eth: balances.eth, ethWei: balances.ethWei } },
        });
    } catch (error) {
        console.error('[Wallet Route] Connect error:', error);
        res.status(500).json({ success: false, error: errorMessage(error, 'Failed to connect wallet') });
    }
});

// GET /api/wallet/:address/balance - Native ETH balance on the configured chain
router.get('/:address/balance', async (req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await WalletService.getBalances(req.params.address as string) });
    } catch (error) {
        console.error('[Wallet Route] Balance error:', error);
        res.status(500).json({ success: false, error: errorMessage(error, 'Failed to fetch balance') });
    }
});

// GET /api/wallet/:address/channels - The wallet's payment channels
router.get('/:address/channels', async (req: Request, res: Response) => {
    try {
        const address = req.params.address as string;
        const channels = (await ChannelService.getUserChannels(address)).map((c) => ({
            channelId: c.channelId,
            partnerAddress: c.agentB,
            deposit: c.deposit,
            balance: c.balanceA,
            spent: c.balanceB,
            status: c.status,
            expiresAt: c.expiresAt,
        }));
        res.json({ success: true, data: { address, channels, count: channels.length } });
    } catch (error) {
        console.error('[Wallet Route] Channels error:', error);
        res.status(500).json({ success: false, error: errorMessage(error, 'Failed to fetch channels') });
    }
});

// POST /api/wallet/:address/fund-channel - Register a channel the user opened on-chain
// Body: { txHash } of the PaymentChannel.open() transaction
router.post('/:address/fund-channel', async (req: Request, res: Response) => {
    try {
        const { txHash } = req.body;
        if (!txHash) {
            return res.status(400).json({ success: false, error: 'Missing required field: txHash (the open() transaction)' });
        }
        const channel = await ChannelService.registerOpened(req.params.address as string, txHash);
        res.json({ success: true, data: channel });
    } catch (error) {
        console.error('[Wallet Route] Register channel error:', error);
        res.status(400).json({ success: false, error: errorMessage(error, 'Failed to register channel') });
    }
});

export default router;
