// Closing the browser during a paid run: it finishes on the server, is charged by the normal rule
// and its result is saved. Real HTTP server and clients; only the agents and the chain are fake.
// Runs in memory, and again on Postgres when TEST_DATABASE_URL is set (see guest.test.ts).
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { config } from '../src/config';
import orchestratorRouter from '../src/routes/orchestrator';
import { ChannelService } from '../src/services/ChannelService';
import { getSQL, initDatabase } from '../src/services/DatabaseService';
import { GuestTrialService } from '../src/services/GuestTrialService';
import { loadRun, RunView } from '../src/services/RunStore';
import { approveAndSign, CHANNEL_ID, fakeAgents, fakeChannel, payer, planFor, seed, THREE_STEPS_WEI } from './helpers';

const DB = process.env.TEST_DATABASE_URL || '';
const LOCAL_DB = /@(localhost|127\.0\.0\.1)[:/]/.test(DB);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let base = '';
let api: http.Server;
let agents: http.Server;
let calls: string[] = [];
let respond: (service: string) => { status: number; body: Record<string, unknown> } | null = () => null;

const listen = async (server: http.Server) => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

before(async () => {
    config.databaseUrl = '';
    await seed(); // the agent registry stays in memory in both modes
    agents = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', async () => {
            const { service_type: service, input } = JSON.parse(body);
            calls.push(service);
            await sleep(60);
            const special = respond(service);
            res.statusCode = special?.status ?? 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(special?.body ?? { success: true, output: (await fakeAgents('', service, input)).output, cost: 1 }));
        });
    });
    config.agentServerUrl = await listen(agents);
    const app = express();
    app.use(express.json());
    app.use('/api/orchestrator', orchestratorRouter);
    api = http.createServer(app);
    base = `${await listen(api)}/api/orchestrator`;
});
after(() => {
    api.close();
    agents.close();
    setTimeout(() => process.exit(), 300).unref(); // the pg pool would keep the process alive
});
afterEach(() => {
    mock.restoreAll();
    calls = [];
    respond = () => null;
});

/** Start a run and drop the connection as soon as `until` matches a streamed line. */
async function startAndLeave(body: unknown, until: (line: { type: string; step?: number; state?: string }) => boolean, path = '/plans/run') {
    const leave = new AbortController();
    const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(body),
        signal: leave.signal,
    });
    const lines: { type: string; step?: number; state?: string }[] = [];
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body!) {
        buffer += decoder.decode(chunk, { stream: true });
        const parts = buffer.split('\n');
        buffer = parts.pop()!;
        for (const part of parts) lines.push(JSON.parse(part));
        if (lines.some(until)) break;
    }
    leave.abort();
    return lines;
}

async function getRun(id: string): Promise<{ status: number; run: RunView }> {
    const res = await fetch(`${base}/plans/runs/${id}`);
    return { status: res.status, run: ((await res.json()) as { data: RunView }).data };
}

async function waitForResult(id: string): Promise<RunView> {
    for (let i = 0; i < 100; i++) {
        const { run } = await getRun(id);
        if (run?.status === 'finished') return run;
        await sleep(30);
    }
    throw new Error('the run never finished');
}

const start = async () => {
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    return { id: quote.approvalId, body: { approvalId: quote.approvalId, userWallet: payer.address, voucher } };
};

function suite(mode: string) {
    test(`${mode}: leaving after the second step: the run finishes, is charged in full and the result is saved`, async () => {
        const channel = fakeChannel();
        const { id, body } = await start();
        const seen = await startAndLeave(body, (l) => l.step === 2 && l.state === 'done');
        assert.ok(!seen.some((l) => l.type === 'result' || (l.step === 3 && l.state === 'done')), 'left before the end');

        // Coming back while it still runs shows the outputs so far
        const { run: during } = await getRun(id);
        if (during.status === 'running') assert.equal(during.progress.find((e) => e.id === 's2')?.result?.output, 'A summary.');

        const run = await waitForResult(id);
        assert.deepEqual(calls, ['scraper', 'summarizer', 'translation']);
        assert.equal(run.result!.success, true, run.result!.error);
        assert.equal(run.result!.charged, true);
        assert.equal(run.result!.steps.length, 3);
        assert.equal(run.result!.finalOutput, run.result!.steps[2].output);
        assert.match(run.result!.finalOutput!, /अनुवाद/);
        assert.equal(channel.commits.length, 1);
        assert.equal(channel.spent, THREE_STEPS_WEI);
        assert.ok(ChannelService.tryLock(CHANNEL_ID), 'the channel is free again');
        ChannelService.unlock(CHANNEL_ID);
    });

    test(`${mode}: leaving at the first step is charged too; the channel stays locked until the run ends`, async () => {
        const channel = fakeChannel();
        const first = await start();
        const second = await start();
        await startAndLeave(first.body, (l) => l.step === 1 && l.state === 'running');
        assert.equal(ChannelService.tryLock(CHANNEL_ID), false);
        await startAndLeave(second.body, (l) => l.type === 'result');
        assert.equal((await getRun(second.id)).status, 404, 'a refused run was never started');
        await waitForResult(first.id);
        assert.equal(channel.spent, THREE_STEPS_WEI);
    });

    test(`${mode}: after leaving, a failed step or a demo response is still free`, async () => {
        const channel = fakeChannel();
        const failing = await start();
        respond = (s) => (s === 'translation' ? { status: 400, body: { success: false, error: 'No text' } } : null);
        await startAndLeave(failing.body, (l) => l.step === 2 && l.state === 'done');
        const failed = await waitForResult(failing.id);
        assert.equal(failed.result!.success, false);
        assert.equal(failed.result!.charged, false);
        assert.equal(failed.result!.steps.length, 2);

        config.demoMode = true;
        const demo = await start();
        respond = (s) => (s === 'translation' ? { status: 503, body: { success: false, error_type: 'llm_unavailable', error: 'down' } } : null);
        await startAndLeave(demo.body, (l) => l.step === 2 && l.state === 'done');
        assert.equal((await waitForResult(demo.id)).result!.charged, false);
        config.demoMode = false;
        assert.equal(channel.commits.length, 0);
    });

    test(`${mode}: an approval runs once, and a bad voucher does not use it up`, async () => {
        const channel = fakeChannel();
        const { id, body } = await start();
        await startAndLeave({ ...body, voucher: { ...body.voucher, cumulativeAmount: '1' } }, (l) => l.type === 'result');
        assert.equal((await getRun(id)).status, 404);
        await startAndLeave(body, (l) => l.type === 'result');
        calls = [];
        await startAndLeave(body, (l) => l.type === 'result');
        assert.deepEqual(calls, []);
        assert.equal(channel.commits.length, 1);
        assert.equal((await getRun(id)).run.result!.charged, true, 'the saved result is untouched');
    });

    test(`${mode}: unknown and malformed ids give nothing away`, async () => {
        assert.equal((await getRun('0'.repeat(32))).status, 404);
        assert.equal((await getRun(payer.address)).status, 404);
    });
}

suite('memory');

test('the free trial still stops when the visitor leaves', async () => {
    mock.method(GuestTrialService, 'reserve', async () => async () => {});
    const seen: string[] = [];
    mock.method(GuestTrialService, 'run', async (_g: string, _r: unknown, o: { signal: AbortSignal; onPlan: (s: unknown) => void }) => {
        o.onPlan([]);
        await new Promise<void>((r) => o.signal.addEventListener('abort', () => { seen.push('stopped'); r(); }));
        return { success: false, steps: [], totalCost: 0, totalDuration: 0 };
    });
    await startAndLeave({ goal: 'x' }, (l) => l.type === 'plan', '/trial');
    for (let i = 0; i < 50 && seen.length === 0; i++) await sleep(20);
    assert.deepEqual(seen, ['stopped']);
});

test('Postgres', { skip: LOCAL_DB ? false : 'set TEST_DATABASE_URL (local, throwaway) to run' }, async () => {
    config.databaseUrl = DB;
    config.databaseDriver = 'pg';
    await initDatabase();
});
if (LOCAL_DB) {
    suite('Postgres');

    test('Postgres: a run whose server died is reported as interrupted, with the outputs it had', async () => {
        fakeChannel();
        const { id, body } = await start();
        await startAndLeave(body, (l) => l.type === 'result');
        const sql = getSQL()!;
        const [row] = await sql`SELECT data FROM goal_runs WHERE id = ${id}`;
        const data = JSON.parse(row.data);
        const [s1] = data.result.steps;
        delete data.result;
        data.progress = { s1: { type: 'step', id: 's1', step: 1, state: 'done', elapsedMs: 5, at: 0, result: s1 } };
        await sql`UPDATE goal_runs SET status = 'running', data = ${JSON.stringify(data)}, updated_at = NOW() - INTERVAL '5 minutes' WHERE id = ${id}`;
        const run = (await loadRun(id))!;
        assert.equal(run.status, 'finished');
        assert.equal(run.result!.success, false);
        assert.equal(run.result!.charged, undefined); // not claimed either way
        assert.equal(run.result!.steps.length, 1);
    });

    test('Postgres: if outputs cannot be saved, the run is not charged', async () => {
        const channel = fakeChannel();
        const { id, body } = await start();
        const sql = getSQL()!;
        // Break saving once the run has started
        await sql`CREATE OR REPLACE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$ LANGUAGE plpgsql`;
        await sql`CREATE TRIGGER refuse_update BEFORE UPDATE ON goal_runs FOR EACH ROW EXECUTE FUNCTION refuse()`;
        try {
            const lines = (await startAndLeave(body, (l) => l.type === 'result')) as { type: string; data?: { success: boolean; charged: boolean } }[];
            const result = lines.find((l) => l.type === 'result')!.data!;
            assert.equal(result.success, false);
            assert.equal(result.charged, false);
            assert.equal(channel.commits.length, 0);
        } finally {
            await sql`DROP TRIGGER refuse_update ON goal_runs`;
        }
        assert.ok(id);
    });
}
