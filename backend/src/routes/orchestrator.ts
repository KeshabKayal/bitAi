import { Request, Response, Router } from 'express';
import { OrchestratorService, VoucherInput, WorkflowResult, WorkflowStep } from '../services/OrchestratorService';
import { GoalService } from '../services/GoalService';
import { ExecutorOptions, StepEvent } from '../services/PlanExecutor';
import { GuestTrialService, TRIAL_LIMITS, TrialLimitError } from '../services/GuestTrialService';
import { PlanCountError, PlanLimitError } from '../services/PlanLimit';
import { loadRun } from '../services/RunStore';
import { checkGoal, InvalidPlanError } from '../services/PlannerService';

const router = Router();

/** The goal was fine to try, but the model's plan was not valid: 422, nothing run or charged. */
function planError(res: Response, error: unknown): void {
    const invalid = error instanceof InvalidPlanError;
    const message = error instanceof Error ? error.message : 'Planning failed';
    const status = invalid ? 422 : error instanceof PlanLimitError ? 429 : error instanceof PlanCountError ? 503 : 400;
    res.status(status).json({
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

type RunLine = StepEvent | { type: 'plan'; steps: unknown } | { type: 'ping' } | { type: 'result'; data: WorkflowResult } | { type: 'error'; error: string };

/**
 * Answer a run. With "Accept: application/x-ndjson" the steps are streamed as they happen, one
 * JSON line per event, ending with a "result" (or "error") line; otherwise one JSON reply.
 * `signal` fires if the client disconnects; the free trial stops then, a paid run doesn't.
 */
async function answerRun(req: Request, res: Response, run: (options: ExecutorOptions, write: (line: RunLine) => void) => Promise<WorkflowResult>): Promise<void> {
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    if (req.get('accept')?.includes('application/x-ndjson')) {
        const write = (line: RunLine) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(line) + '\n'); };
        res.status(200).set({
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no', // no proxy buffering, or the progress arrives all at once
        });
        res.flushHeaders();
        const ping = setInterval(() => write({ type: 'ping' }), 15_000);
        try {
            write({ type: 'result', data: await run({ onEvent: write, signal: gone.signal }, write) });
        } catch (error: unknown) {
            write({ type: 'error', error: error instanceof Error ? error.message : 'The run failed' });
        } finally {
            clearInterval(ping);
            res.end();
        }
        return;
    }
    try {
        res.json({ success: true, data: await run({ signal: gone.signal }, () => undefined) });
    } catch (error: unknown) {
        planError(res, error);
    }
}

/**
 * POST /api/orchestrator/plans/run
 * Run the approved plan. Steps, agents and prices come from the stored approval, never the client.
 * Once started it finishes and is charged by the normal rule even if the client disconnects;
 * GET /plans/runs/:approvalId returns the progress and the saved result.
 * Body: { approvalId, userWallet, voucher: { cumulativeAmount, signature } }
 */
router.post('/plans/run', async (req, res) => {
    const { approvalId, userWallet, voucher } = req.body ?? {};
    if (typeof userWallet !== 'string') return res.status(400).json({ success: false, error: 'Missing required field: userWallet' });
    await answerRun(req, res, ({ onEvent }) => GoalService.run(approvalId, userWallet, voucher as VoucherInput, undefined, { onEvent }));
});

/**
 * GET /api/orchestrator/plans/runs/:id
 * A started paid run: its progress, then its result, kept for 7 days. The id is the approval id,
 * which works as the key to it.
 */
router.get('/plans/runs/:id', async (req, res) => {
    try {
        const run = await loadRun(req.params.id);
        res.set('Cache-Control', 'no-store');
        if (!run) return res.status(404).json({ success: false, error: 'No saved run with this id' });
        res.json({ success: true, data: run });
    } catch (error: unknown) {
        console.error('[Run] Could not load a run:', error instanceof Error ? error.message : error);
        res.status(503).json({ success: false, error: 'The saved run is unavailable right now' });
    }
});

/**
 * GET /api/orchestrator/trial
 * Is the free trial available, and how many runs has this visitor left today?
 */
router.get('/trial', async (req, res) => {
    try {
        res.json({ success: true, data: await GuestTrialService.status(req.ip) });
    } catch (error: unknown) {
        res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
    }
});

/**
 * POST /api/orchestrator/trial
 * Free trial, no payment: plan and run one short goal. Never touches a channel or a voucher.
 * Body: { goal }. Streams like /plans/run, with a "plan" line first.
 */
router.post('/trial', async (req, res) => {
    let goal: string;
    try {
        goal = checkGoal(req.body?.goal, TRIAL_LIMITS.goalLength);
    } catch (error: unknown) {
        return res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Invalid goal' });
    }
    let release: () => Promise<void>;
    try {
        release = await GuestTrialService.reserve(req.ip);
    } catch (error: unknown) {
        if (error instanceof TrialLimitError) return res.status(429).json({ success: false, error: error.message });
        console.error('[Trial] Could not count the run:', error instanceof Error ? error.message : error);
        return res.status(503).json({ success: false, error: 'The free trial is unavailable right now' }); // never run uncounted
    }
    await answerRun(req, res, (options, write) =>
        GuestTrialService.run(goal, release, { ...options, onPlan: (steps) => write({ type: 'plan', steps }) }));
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
