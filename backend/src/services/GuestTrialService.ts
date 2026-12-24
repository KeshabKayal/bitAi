import { createHmac } from 'node:crypto';
import { config } from '../config';
import { clientKey } from '../utils/clientIp';
import { getSQL, SqlClient } from './DatabaseService';
import type { StepResult, WorkflowResult } from './OrchestratorService';
import { combineOutputs, ExecuteFn, executePlan, ExecutorOptions } from './PlanExecutor';
import { GoalService } from './GoalService';
import { checkGoal, InvalidPlanError, ModelCaller } from './PlannerService';
import { AgentService } from './AgentService';

/**
 * Free trial for visitors without a wallet: one short goal, real model output, no payment.
 * This file never uses ChannelService: there is no channel, voucher or charge anywhere in it.
 * The limits live in Postgres, so they hold across restarts and instances. Without a database
 * the trial is off.
 */
export const TRIAL_LIMITS = {
    goalLength: 300,         // characters of the goal
    steps: 3,
    inputLength: 6000,       // characters of page text or output passed to one agent
    runsPerVisitor: 2,       // per UTC day
    runsTotal: 30,           // per UTC day, everybody together
} as const;

const TOTAL = 'total';

export class TrialLimitError extends Error {}

/** A keyed hash, so the table holds no IP addresses. */
export function visitorId(ip: string | undefined): string {
    return createHmac('sha256', config.trialIpSalt || 'local').update(clientKey(ip)).digest('hex');
}

/** Add one run if the count is still below max. One statement, so parallel requests can't both take the last run. */
async function take(sql: SqlClient, visitor: string, max: number): Promise<boolean> {
    const rows = await sql`
        INSERT INTO guest_trial_usage AS u (day, visitor, runs)
        VALUES ((NOW() AT TIME ZONE 'UTC')::date, ${visitor}, 1)
        ON CONFLICT (day, visitor) DO UPDATE SET runs = u.runs + 1 WHERE u.runs < ${max}
        RETURNING runs
    `;
    return rows.length > 0;
}

async function giveBack(sql: SqlClient, visitor: string): Promise<void> {
    await sql`
        UPDATE guest_trial_usage SET runs = GREATEST(runs - 1, 0)
        WHERE day = (NOW() AT TIME ZONE 'UTC')::date AND visitor = ${visitor}
    `;
}

function limitText(input: unknown): unknown {
    if (typeof input !== 'object' || input === null) return input;
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, TRIAL_LIMITS.inputLength) : v]));
}

export class GuestTrialService {
    static async status(ip: string | undefined) {
        const sql = getSQL();
        const limits = { goalLength: TRIAL_LIMITS.goalLength, runsPerVisitor: TRIAL_LIMITS.runsPerVisitor, runsTotal: TRIAL_LIMITS.runsTotal };
        if (!sql) return { available: false, runsLeft: 0, limits };
        const visitor = visitorId(ip);
        const rows = await sql`
            SELECT visitor, runs FROM guest_trial_usage
            WHERE day = (NOW() AT TIME ZONE 'UTC')::date AND visitor IN (${visitor}, ${TOTAL})
        `;
        const used = (who: string) => Number(rows.find((r) => r.visitor === who)?.runs ?? 0);
        const runsLeft = Math.max(0, Math.min(TRIAL_LIMITS.runsPerVisitor - used(visitor), TRIAL_LIMITS.runsTotal - used(TOTAL)));
        return { available: true, runsLeft, limits };
    }

    /** Count a run before any model is called. Throws TrialLimitError when a limit is reached. */
    static async reserve(ip: string | undefined): Promise<() => Promise<void>> {
        const sql = getSQL();
        if (!sql) throw new TrialLimitError('The free trial is not available on this server');
        const visitor = visitorId(ip);
        await sql`DELETE FROM guest_trial_usage WHERE day < (NOW() AT TIME ZONE 'UTC')::date - 7`;
        if (!(await take(sql, visitor, TRIAL_LIMITS.runsPerVisitor))) {
            throw new TrialLimitError(`You have used your ${TRIAL_LIMITS.runsPerVisitor} free runs for today. Connect a wallet to run more.`);
        }
        if (!(await take(sql, TOTAL, TRIAL_LIMITS.runsTotal))) {
            await giveBack(sql, visitor);
            throw new TrialLimitError('All free trial runs for today are used. Try again tomorrow, or connect a wallet.');
        }
        return async () => {
            await giveBack(sql, visitor);
            await giveBack(sql, TOTAL);
        };
    }

    /**
     * Plan and run a goal that was already reserved. If no plan can be made, no agent runs and
     * the reservation is returned; once an agent has started, the run counts whatever happens.
     */
    static async run(
        goal: string,
        release: () => Promise<void>,
        options: ExecutorOptions & { onPlan?: (steps: unknown) => void; callModel?: ModelCaller } = {}
    ): Promise<WorkflowResult> {
        const started = Date.now();
        const { onPlan, callModel, ...execOptions } = options;
        const results: StepResult[] = [];
        let steps;
        try {
            const plan = await GoalService.previewPlan(checkGoal(goal, TRIAL_LIMITS.goalLength), callModel);
            if (!plan.feasible) throw new Error(`This goal can't be done with the available agents. ${plan.reason}`);
            if (plan.steps.length > TRIAL_LIMITS.steps) {
                throw new Error(`This goal needs ${plan.steps.length} steps; the free trial allows ${TRIAL_LIMITS.steps}.`);
            }
            steps = plan.steps;
        } catch (error) {
            await release();
            if (error instanceof InvalidPlanError) throw new Error(`No valid plan could be made for this goal (${error.message}). Try rephrasing it.`);
            throw error;
        }
        onPlan?.(steps);

        const execute: ExecuteFn = execOptions.execute ?? AgentService.execute.bind(AgentService);
        const reply = (success: boolean, error?: string): WorkflowResult => ({
            success,
            steps: results.map((r) => ({ ...r, cost: 0 })),
            finalOutput: success ? combineOutputs(steps, results) : undefined,
            totalCost: 0,
            totalDuration: Date.now() - started,
            charged: false,
            error,
        });
        try {
            await executePlan(steps, results, {
                ...execOptions,
                allowDemo: false, // the trial shows real model output or an error, never a stand-in
                execute: (wallet, service, input, opts) => execute(wallet, service, limitText(input), opts),
            });
            return reply(true);
        } catch (error) {
            return reply(false, error instanceof Error ? error.message : 'The run failed');
        }
    }
}
