import { randomBytes } from 'node:crypto';
import { getSQL } from './DatabaseService';

/**
 * Plans and approvals, kept server-side so a client only ever refers to them by id.
 * Postgres when configured (another instance may serve the next request), else memory.
 */
const TTL_MS = 60 * 60 * 1000;
const memory = new Map<string, { kind: string; payload: unknown; createdAt: number }>();

export class PlanStore {
    static async save(kind: 'plan' | 'approval', payload: unknown): Promise<string> {
        const id = randomBytes(16).toString('hex');
        const sql = getSQL();
        if (sql) {
            await sql`DELETE FROM orchestrator_records WHERE created_at < NOW() - INTERVAL '1 day'`;
            await sql`INSERT INTO orchestrator_records (id, kind, payload) VALUES (${id}, ${kind}, ${JSON.stringify(payload)})`;
        } else {
            for (const [key, r] of memory) if (Date.now() - r.createdAt > TTL_MS) memory.delete(key);
            // Clone, so nothing can change a stored plan by reference
            memory.set(id, { kind, payload: JSON.parse(JSON.stringify(payload)), createdAt: Date.now() });
        }
        return id;
    }

    static async load<T>(kind: 'plan' | 'approval', id: unknown): Promise<T> {
        const missing = new Error(`This ${kind} has expired or does not exist. Make a new plan.`);
        if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw missing;
        const sql = getSQL();
        if (sql) {
            const rows = await sql`
                SELECT payload FROM orchestrator_records
                WHERE id = ${id} AND kind = ${kind} AND created_at > NOW() - INTERVAL '1 hour'
            `;
            if (rows.length === 0) throw missing;
            const payload = rows[0].payload;
            return (typeof payload === 'string' ? JSON.parse(payload) : payload) as T;
        }
        const rec = memory.get(id);
        if (!rec || rec.kind !== kind || Date.now() - rec.createdAt > TTL_MS) throw missing;
        return JSON.parse(JSON.stringify(rec.payload)) as T;
    }
}
