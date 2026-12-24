import { getSQL } from './DatabaseService';
import type { StepResult, WorkflowResult } from './OrchestratorService';
import type { ApprovedStep, StepEvent } from './PlanExecutor';

/**
 * Paid goal runs, saved while they run, so the user can close the page and see the result later.
 * The id is the approval id: 128 random bits that only the payer's browser gets. Knowing it is
 * what gives access to the outputs; runs are never listed by wallet, since addresses are public.
 * Postgres when configured, else memory (lost on restart).
 */
const KEEP_DAYS = 7;
const MEMORY_MAX = 200;
const HEARTBEAT_MS = 20_000;
const STALE_MS = 90_000; // no heartbeat for this long: the process that ran it is gone

interface RunData {
    goal: string;
    steps: ApprovedStep[];
    progress: Record<string, StepEvent & { at: number }>;
    result?: WorkflowResult;
}

export interface RunView {
    id: string;
    goal: string;
    status: 'running' | 'finished';
    steps: ApprovedStep[];
    progress: StepEvent[];
    result?: WorkflowResult;
}

interface MemoryRow { status: string; data: string; updatedAt: number }
const memory = new Map<string, MemoryRow>();

/** false when a run with this id exists already. */
async function insert(id: string, data: RunData): Promise<boolean> {
    const sql = getSQL();
    if (sql) {
        await sql`DELETE FROM goal_runs WHERE updated_at < NOW() - make_interval(days => ${KEEP_DAYS})`;
        const rows = await sql`
            INSERT INTO goal_runs (id, status, data) VALUES (${id}, 'running', ${JSON.stringify(data)})
            ON CONFLICT (id) DO NOTHING RETURNING id
        `;
        return rows.length > 0;
    }
    if (memory.has(id)) return false;
    for (const [key, row] of memory) {
        if (memory.size < MEMORY_MAX) break;
        if (row.status !== 'running') memory.delete(key); // oldest finished first
    }
    memory.set(id, { status: 'running', data: JSON.stringify(data), updatedAt: Date.now() });
    return true;
}

async function update(id: string, status: 'running' | 'finished', data: RunData): Promise<void> {
    const sql = getSQL();
    if (sql) await sql`UPDATE goal_runs SET status = ${status}, data = ${JSON.stringify(data)}, updated_at = NOW() WHERE id = ${id}`;
    else memory.set(id, { status, data: JSON.stringify(data), updatedAt: Date.now() });
}

async function touch(id: string): Promise<void> {
    const sql = getSQL();
    if (sql) await sql`UPDATE goal_runs SET updated_at = NOW() WHERE id = ${id}`;
    else {
        const row = memory.get(id);
        if (row) row.updatedAt = Date.now();
    }
}

/** Writes one run's progress, in order. */
export class RunRecorder {
    private queue: Promise<void> = Promise.resolve();
    private unsaved = false;
    private readonly heartbeat: NodeJS.Timeout;

    private constructor(private readonly id: string, private readonly data: RunData) {
        this.heartbeat = setInterval(() => {
            touch(id).catch((e) => console.error('[Run] Heartbeat failed:', e instanceof Error ? e.message : e));
        }, HEARTBEAT_MS);
        this.heartbeat.unref();
    }

    /** Throws if this approval was already started, so one approval is one run. */
    static async start(id: string, goal: string, steps: ApprovedStep[]): Promise<RunRecorder> {
        const data: RunData = { goal, steps, progress: {} };
        if (!(await insert(id, data))) throw new Error('This plan was already started. Make a new plan to run it again.');
        return new RunRecorder(id, data);
    }

    event(event: StepEvent): void {
        this.data.progress[event.id] = { ...event, at: Date.now() };
        this.unsaved = true;
        this.queue = this.queue.then(() => this.write('running')).catch((e) => {
            this.unsaved = true;
            console.error('[Run] Could not save progress:', e instanceof Error ? e.message : e);
        });
    }

    private async write(status: 'running' | 'finished'): Promise<void> {
        this.unsaved = false;
        await update(this.id, status, this.data);
    }

    /** Every output is stored when this returns; throws if that is not possible. */
    async saved(): Promise<void> {
        await this.queue;
        if (this.unsaved) await this.write('running');
    }

    async finish(result: WorkflowResult): Promise<void> {
        clearInterval(this.heartbeat);
        await this.queue;
        this.data.result = result;
        this.data.progress = {}; // the result holds every output
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.write('finished');
            } catch (error) {
                console.error(`[Run] Could not save the result (attempt ${attempt}):`, error instanceof Error ? error.message : error);
                if (attempt === 3) return; // the step outputs were saved before charging
                await new Promise((r) => setTimeout(r, 500 * attempt));
            }
        }
    }
}

export async function loadRun(id: unknown): Promise<RunView | null> {
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null;
    const sql = getSQL();
    let status: string;
    let raw: string;
    let age: number;
    if (sql) {
        const [row] = await sql`SELECT status, data, EXTRACT(EPOCH FROM NOW() - updated_at) * 1000 AS age FROM goal_runs WHERE id = ${id}`;
        if (!row) return null;
        ({ status, data: raw } = row);
        age = Number(row.age);
    } else {
        const row = memory.get(id);
        if (!row) return null;
        ({ status, data: raw } = row);
        age = Date.now() - row.updatedAt;
    }
    const data = JSON.parse(raw) as RunData;
    const events = Object.values(data.progress);
    const view = { id, goal: data.goal, steps: data.steps };
    if (status === 'running' && age > STALE_MS) {
        const done = events.map((e) => e.result).filter((r): r is StepResult => Boolean(r)).sort((a, b) => a.step - b.step);
        return {
            ...view, status: 'finished', progress: [],
            // `charged` is left out: only the channel can say, if the server stopped at that very moment
            result: {
                success: false, steps: done, totalCost: 0, totalDuration: 0,
                error: 'The server restarted before this run was finished. The Payments tab shows what your channel has spent.',
            },
        };
    }
    const active = ['running', 'retrying', 'fallback'];
    return {
        ...view,
        status: status === 'running' ? 'running' : 'finished',
        progress: events.map(({ at, ...e }) => (active.includes(e.state) ? { ...e, elapsedMs: e.elapsedMs + Math.max(0, Date.now() - at) } : e)),
        result: data.result,
    };
}
