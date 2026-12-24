import { api } from './api';
import type { SavedRun } from '../types';

/**
 * The last paid run started in this browser. A run finishes on the server even if the page is
 * closed, so its id is kept here to show the result when the user comes back.
 */
const KEY = 'roguecapital_goal_run';

export const lastRun = {
    get: (): string | null => { try { return localStorage.getItem(KEY); } catch { return null; } },
    set: (id: string) => { try { localStorage.setItem(KEY, id); } catch { /* private mode: no return view */ } },
    clear: () => { try { localStorage.removeItem(KEY); } catch { /* ignore */ } },
};

/**
 * Follow a run until it is finished. Returns null if the server has no such run (it was refused
 * before it started, or is older than 7 days). Network errors are retried: the run goes on.
 */
export async function followRun(id: string, onUpdate: (run: SavedRun) => void, signal: AbortSignal, intervalMs = 3000): Promise<SavedRun | null> {
    while (!signal.aborted) {
        try {
            const run = (await api.getRun(id)).data.data;
            if (signal.aborted) return null;
            onUpdate(run);
            if (run.status === 'finished') return run;
        } catch (error) {
            if ((error as { response?: { status?: number } }).response?.status === 404) return null;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    return null;
}
