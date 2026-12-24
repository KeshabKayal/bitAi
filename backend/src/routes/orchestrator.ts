import { Response, Router } from 'express';
import { OrchestratorService, VoucherInput, WorkflowStep } from '../services/OrchestratorService';
import { GoalService } from '../services/GoalService';
import { InvalidPlanError } from '../services/PlannerService';

const router = Router();

/** The goal was fine to try, but the model's plan was not valid: 422, nothing run or charged. */
function planError(res: Response, error: unknown): void {
    const invalid = error instanceof InvalidPlanError;
    const message = error instanceof Error ? error.message : 'Planning failed';
    res.status(invalid ? 422 : 400).json({
        success: false,
        error: invalid ? `No valid plan could be made for this goal (${message}). Try rephrasing it.` : message,
    });
}

/**
 * POST /api/orchestrator/plan
 * Turn a goal into a validated, priced plan over the registered agents. Runs and charges nothing.
 * Body: { goal }  ->  { feasible: true, planId, steps, totalUsd, totalWei } or { feasible: false, reason }
 */
router.post('/plan', async (req, res) => {
    try {
        res.json({ success: true, data: await GoalService.createPlan(req.body?.goal) });
    } catch (error: unknown) {
        planError(res, error);
    }
});

/**
 * POST /api/orchestrator/plans/remove-step
 * Body: { planId, stepId }  ->  the new plan (a removed step's dependents are rewired or removed)
 */
router.post('/plans/remove-step', async (req, res) => {
    try {
        res.json({ success: true, data: await GoalService.removeStep(req.body?.planId, req.body?.stepId) });
    } catch (error: unknown) {
        planError(res, error);
    }
});

/**
 * POST /api/orchestrator/plans/approve
 * Price the plan again from the registry and get the one EIP-712 voucher that covers it.
 * Body: { planId, userWallet, channelId }
 */
router.post('/plans/approve', async (req, res) => {
    try {
        const { planId, userWallet, channelId } = req.body ?? {};
        if (typeof userWallet !== 'string' || typeof channelId !== 'string') {
            return res.status(400).json({ success: false, error: 'Missing required fields: planId, userWallet, channelId' });
        }
        res.json({ success: true, data: await GoalService.approve(planId, userWallet, channelId) });
    } catch (error: unknown) {
        planError(res, error);
    }
});

/**
 * POST /api/orchestrator/plans/run
 * Run the approved plan. Steps, agents and prices come from the stored approval, never the client.
 * Body: { approvalId, userWallet, voucher: { cumulativeAmount, signature } }
 */
router.post('/plans/run', async (req, res) => {
    try {
        const { approvalId, userWallet, voucher } = req.body ?? {};
        if (typeof userWallet !== 'string') return res.status(400).json({ success: false, error: 'Missing required field: userWallet' });
        res.json({ success: true, data: await GoalService.run(approvalId, userWallet, voucher as VoucherInput) });
    } catch (error: unknown) {
        planError(res, error);
    }
});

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
