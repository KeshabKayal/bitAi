import { Router, Request, Response } from 'express';
import { ChannelService } from '../services/ChannelService';
import { ApiResponse, PaymentChannel } from '../types';

const router = Router();

// Get channel state
router.get('/channel/:channelId', async (req: Request, res: Response) => {
    try {
        const channelId = req.params.channelId as string;
        const channel = await ChannelService.getChannel(channelId);

        if (!channel) {
            res.status(404).json({
                success: false,
                error: 'Channel not found',
            } as ApiResponse<null>);
            return;
        }

        res.json({
            success: true,
            data: channel,
        } as ApiResponse<PaymentChannel>);
    } catch (error) {
        console.error('Error fetching channel:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch channel',
        } as ApiResponse<null>);
    }
});

// Step 1 of closing: get the final-state message the payer must sign with their wallet
router.post('/settle', async (req: Request, res: Response) => {
    try {
        const { channel_id } = req.body;
        if (!channel_id) {
            res.status(400).json({ success: false, error: 'channel_id is required' } as ApiResponse<null>);
            return;
        }

        const { message, payer } = await ChannelService.getCloseMessage(channel_id);
        res.json({
            success: true,
            data: {
                requires_signing: true,
                channel_id,
                payer,
                message,
            },
        });
    } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Failed to prepare settlement';
        res.status(400).json({ success: false, error: errorMessage } as ApiResponse<null>);
    }
});

// Step 2 of closing: submit the payer's signature over the final-state message
router.post('/settle/confirm', async (req: Request, res: Response) => {
    try {
        const { channel_id, signature } = req.body;
        if (!channel_id || !signature) {
            res.status(400).json({ success: false, error: 'channel_id and signature are required' } as ApiResponse<null>);
            return;
        }

        const channel = await ChannelService.closeWithSignature(channel_id, signature);
        res.json({
            success: true,
            data: {
                channel_id: channel.channelId,
                status: channel.status,
                nonce: channel.nonce,
                final_balances: {
                    [channel.agentA]: channel.balanceA,
                    [channel.agentB]: channel.balanceB,
                },
            },
        });
    } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Failed to settle channel';
        res.status(400).json({ success: false, error: errorMessage } as ApiResponse<null>);
    }
});

// Get transaction history for a channel
router.get('/channel/:channelId/transactions', async (req: Request, res: Response) => {
    try {
        const channelId = req.params.channelId as string;
        const limit = parseInt(req.query.limit as string) || 50;
        const offset = parseInt(req.query.offset as string) || 0;

        const transactions = await ChannelService.getTransactions(channelId, limit, offset);

        res.json({
            success: true,
            data: {
                channelId,
                transactions,
                count: transactions.length,
            },
        });
    } catch (error) {
        console.error('Error fetching channel transactions:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch channel transactions',
        } as ApiResponse<null>);
    }
});

// Get all channels (for debugging/admin)
router.get('/channels', async (_req: Request, res: Response) => {
    try {
        // Get savings metrics which includes channel count
        const metrics = await ChannelService.getSavingsMetrics();

        res.json({
            success: true,
            data: {
                totalTransactions: metrics.totalTransactions,
                savingsPercent: metrics.savingsPercent,
            },
        });
    } catch (error) {
        console.error('Error fetching channels:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch channels',
        } as ApiResponse<null>);
    }
});

export default router;

