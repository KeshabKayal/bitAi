import { Router } from 'express';
import { OrchestratorService, VoucherInput, WorkflowStep } from '../services/OrchestratorService';

const router = Router();

/**
 * POST /api/orchestrator/quote
 * Price a workflow and get the EIP-712 voucher to sign.
 * Body: { userWallet, channelId, steps: [{ serviceType, input, agentWallet? }] }
 */
router.post('/quote', async (req, res) => {
    try {
        const { userWallet, channelId, steps } = req.body;
        if (!userWallet || !channelId || !Array.isArray(steps)) {
            return res.status(400).json({ success: false, error: 'Missing required fields: userWallet, channelId, steps' });
        }
        const quote = await OrchestratorService.quoteWorkflow(userWallet, channelId, steps as WorkflowStep[]);
        res.json({ success: true, data: quote });
    } catch (error: unknown) {
        res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Failed to quote workflow' });
    }
});

/**
 * POST /api/orchestrator/workflow
 * Run a workflow paid by a signed voucher (verified before any agent runs).
 * Body: { userWallet, channelId, steps, voucher: { cumulativeAmount, signature } }
 */
router.post('/workflow', async (req, res) => {
    try {
        const { userWallet, orchestratorWallet, steps, channelId, voucher } = req.body;
        const payer = userWallet || orchestratorWallet;
        if (!payer || !Array.isArray(steps)) {
            return res.status(400).json({ success: false, error: 'Missing required fields: userWallet, steps' });
        }
        const result = await OrchestratorService.executeWorkflow(payer, steps as WorkflowStep[], channelId, voucher as VoucherInput);
        res.json({ success: true, data: result });
    } catch (error: unknown) {
        res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
    }
});

/**
 * GET /api/orchestrator/pricing/:serviceType
 * Compare pricing for a service across all agents
 */
router.get('/pricing/:serviceType', async (req, res) => {
    try {
        const { serviceType } = req.params;
        const comparison = await OrchestratorService.getPricingComparison(serviceType);

        res.json({ success: true, data: comparison });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        res.status(500).json({ success: false, error: message });
    }
});

export default router;
