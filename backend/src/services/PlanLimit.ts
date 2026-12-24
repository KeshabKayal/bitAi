import { getSQL } from './DatabaseService';
import type { ModelCaller } from './PlannerService';

/**
 * Making a plan costs a model call and nobody pays for it, so all visitors together get a fixed
 * number per UTC day: goals and free trials alike. The count is in Postgres, so it holds across
 * restarts and instances. Without a database it is kept in memory (local development).
 */
export const PLANS_PER_DAY = 100;

export class PlanLimitError extends Error {
    constructor() {
        super(`Today's ${PLANS_PER_DAY} free plans are used up. Planning opens again at 00:00 UTC. `
            + 'Until then you can build a workflow yourself in the Workflow tab.');
    }
}

/** The count could not be read or written: planning stays closed rather than uncounted. */
export class PlanCountError extends Error {}

/** The model was never reached, so the attempt is not counted. */
export class PlannerUnavailableError extends Error {}

let memory = { day: '', plans: 0 };

/** Count one plan if the limit allows it. A single statement, so parallel requests can't pass it. */
async function take(): Promise<void> {
    const sql = getSQL();
    if (!sql) {
        const day = new Date().toISOString().slice(0, 10);
        if (memory.day !== day) memory = { day, plans: 0 };
        if (memory.plans >= PLANS_PER_DAY) throw new PlanLimitError();
        memory.plans++;
        return;
    }
    let rows: unknown[];
    try {
        rows = await sql`
            INSERT INTO plan_usage AS u (day, plans) VALUES ((NOW() AT TIME ZONE 'UTC')::date, 1)
            ON CONFLICT (day) DO UPDATE SET plans = u.plans + 1 WHERE u.plans < ${PLANS_PER_DAY}
            RETURNING plans
        `;
    } catch (error) {
        console.error('[Plan] Could not count a plan:', error instanceof Error ? error.message : error);
        throw new PlanCountError('Planning is unavailable right now. Try again shortly.');
    }
    if (rows.length === 0) throw new PlanLimitError();
}

async function giveBack(): Promise<void> {
    const sql = getSQL();
    if (!sql) memory.plans = Math.max(0, memory.plans - 1);
    else await sql`UPDATE plan_usage SET plans = GREATEST(plans - 1, 0) WHERE day = (NOW() AT TIME ZONE 'UTC')::date`;
}

/**
 * Wrap the model call with the daily limit. Every answered call counts, also when the goal can't
 * be done or the reply is invalid, because it cost the same. An outage doesn't use up the day.
 */
export function limited(callModel: ModelCaller): ModelCaller {
    return async (goal, services) => {
        await take();
        try {
            return await callModel(goal, services);
        } catch (error) {
            if (error instanceof PlannerUnavailableError) {
                await giveBack().catch((e) => console.error('[Plan] Could not return a plan:', e instanceof Error ? e.message : e));
            }
            throw error;
        }
    };
}
