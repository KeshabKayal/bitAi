// Execution: parallel steps, per-step timeout, one retry, fallback agents, combined result.
// Run: npm test
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentService, TemporaryAgentError } from '../src/services/AgentService';
import { GoalService } from '../src/services/GoalService';
import { ApprovedStep, ExecuteFn, executePlan } from '../src/services/PlanExecutor';
import { StepResult } from '../src/services/OrchestratorService';
import { approveAndSign, fakeAgents, fakeChannel, payer, planFor, seed, THREE_STEPS, THREE_STEPS_WEI, URL } from './helpers';

const fast = { timeoutMs: 100, retryDelayMs: 1 };
// One page, summarized and translated independently
const FORK = {
    feasible: true,
    steps: [THREE_STEPS.steps[0], THREE_STEPS.steps[1], { ...THREE_STEPS.steps[2], input: { from: 's1' } }],
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A second summarizer, cheaper than the seeded one ($0.03), and one that costs more
const CHEAP = '0x' + 'a1'.repeat(20);
const PRICEY = '0x' + 'b2'.repeat(20);
async function addSummarizers() {
    const services = [{ type: 'summarizer', description: 'Another summarizer', endpoint: '/execute' }] as never;
    for (const [wallet, priceUsdc] of [[CHEAP, 0.03], [PRICEY, 0.09]] as const) {
        const known = await AgentService.getByWallet((await import('ethers')).ethers.getAddress(wallet));
        if (known) known.active = true;
        else await AgentService.register(services, [{ serviceType: 'summarizer', priceUsdc, unit: 'per request' }] as never, wallet);
    }
}

let seededSummarizer = '';
beforeEach(async () => {
    await seed();
    seededSummarizer = (await AgentService.getByServiceType('summarizer')).find((a) => a.pricing[0].priceUsdc === 0.03
        && a.wallet.toLowerCase() !== CHEAP)!.wallet;
});
afterEach(async () => {
    mock.restoreAll();
    for (const a of await AgentService.getByServiceType('summarizer')) if (a.wallet !== seededSummarizer) a.active = false;
});

async function runPlan(execute: ExecuteFn, reply: unknown = THREE_STEPS) {
    const channel = fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor(reply)).planId);
    const result = await GoalService.run(quote.approvalId, payer.address, voucher, execute, fast);
    return { result, channel, quote };
}

test('independent steps run at the same time; dependent steps wait', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const { result } = await runPlan(async (w, s, i) => {
        active++;
        peak = Math.max(peak, active);
        order.push(`start ${s}`);
        await sleep(30);
        order.push(`end ${s}`);
        active--;
        return fakeAgents(w, s, i);
    }, FORK);
    assert.ok(result.success, result.error);
    assert.equal(peak, 2);
    assert.equal(order[1], 'end scraper');
    assert.deepEqual(result.steps.map((r) => r.step), [1, 2, 3]);
    // Both results are final: neither feeds the other
    assert.match(result.finalOutput!, /^Summary\nA summary\.\n\nTranslation \(Hindi\)\n/);
});

test('a chain runs in order and its final output is the last step', async () => {
    const { result, channel } = await runPlan(fakeAgents);
    assert.ok(result.success, result.error);
    assert.equal(result.finalOutput, result.steps[2].output);
    assert.equal(channel.spent, THREE_STEPS_WEI);
});

test('a temporary error is retried once, on the same agent', async () => {
    let calls = 0;
    const { result, channel } = await runPlan(async (w, s, i) => {
        if (s === 'summarizer' && calls++ === 0) throw new TemporaryAgentError('Agent server returned 503');
        return fakeAgents(w, s, i);
    });
    assert.ok(result.success, result.error);
    assert.equal(calls, 2);
    assert.equal(result.steps[1].attempts, 2);
    assert.equal(result.steps[1].fallbackFrom, undefined);
    assert.equal(channel.spent, THREE_STEPS_WEI);
});

test('a permanent error is not retried and nothing is charged', async () => {
    let calls = 0;
    const { result, channel } = await runPlan(async (_w, s) => {
        calls++;
        throw new Error(`Invalid URL for ${s}`);
    });
    assert.equal(result.success, false);
    assert.match(result.error!, /Step 1 \(scraper\) failed: Invalid URL/);
    assert.equal(calls, 1);
    assert.equal(channel.commits.length, 0);
});

test('after a failed retry the step falls back to an equal or cheaper agent, never a dearer one', async () => {
    await addSummarizers();
    const tried: string[] = [];
    const { result, channel } = await runPlan(async (w, s, i) => {
        if (s !== 'summarizer') return fakeAgents(w, s, i);
        tried.push(w);
        if (tried.length < 3) throw new TemporaryAgentError('Agent server is unreachable');
        return fakeAgents(w, s, i);
    });
    assert.ok(result.success, result.error);
    assert.equal(tried[0], tried[1]);
    assert.notEqual(tried[2], tried[0]);
    assert.notEqual(tried[2].toLowerCase(), PRICEY);
    assert.equal(result.steps[1].fallbackFrom, tried[0]);
    // Exactly the approved total; the payment is recorded for the agent that did the work
    assert.equal(channel.spent, THREE_STEPS_WEI);
    assert.equal(channel.commits[0].payments[1].agentWallet, tried[2]);
});

test('without another agent the run fails after the retry, uncharged', async () => {
    let calls = 0;
    const { result, channel } = await runPlan(async (w, s, i) => {
        if (s !== 'translation') return fakeAgents(w, s, i);
        calls++;
        throw new TemporaryAgentError('Agent server is unreachable');
    });
    assert.equal(result.success, false);
    assert.equal(calls, 2);
    assert.equal(channel.commits.length, 0);
});

test('a step that hangs is timed out, even if the agent ignores the signal', async () => {
    const started = Date.now();
    const { result, channel } = await runPlan(() => new Promise(() => {}));
    assert.equal(result.success, false);
    assert.match(result.error!, /Timed out/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(channel.commits.length, 0);
});

test('a model outage uses the demo response only after the retry, and the run is free', async () => {
    let calls = 0;
    const { result, channel } = await runPlan(async (w, s, i, o) => {
        if (s !== 'summarizer') return fakeAgents(w, s, i);
        calls++;
        assert.equal(o.allowDemo, false);
        throw new TemporaryAgentError('The AI model is unavailable', { success: true, output: 'First sentence.', cost: 0, duration: 1, demo: true, demoReason: 'Gemini unavailable' });
    });
    assert.equal(calls, 2);
    assert.equal(result.success, true);
    assert.equal(result.charged, false);
    assert.equal(channel.commits.length, 0);
});

test('one failure stops the parallel steps and starts no later ones', async () => {
    const steps = [
        { id: 's1', service: 'scraper', input: { from: 'user', value: URL } },
        { id: 's2', service: 'scraper', input: { from: 'user', value: URL } },
        { id: 's3', service: 'summarizer', input: { from: 's2' } },
    ].map((s) => ({ ...s, agentWallet: '0x1', fallbacks: [], priceUsd: 0.02, priceWei: '1' })) as ApprovedStep[];
    const results: StepResult[] = [];
    let stopped = false;
    let n = 0;
    await assert.rejects(executePlan(steps, results, {
        ...fast,
        timeoutMs: 5000,
        execute: async (_w, s, _i, { signal }) => {
            if (s === 'summarizer') assert.fail('must not start');
            if (n++ === 0) throw new Error('bad url');
            await new Promise<void>((_, reject) => signal!.addEventListener('abort', () => { stopped = true; reject(new Error('aborted')); }));
            return assert.fail();
        },
    }), /Step 1 \(scraper\) failed: bad url/);
    assert.equal(stopped, true);
    assert.equal(results.length, 0);
});

test('progress events report each step as it happens, with elapsed time and output', async () => {
    const events: { id: string; state: string; elapsedMs: number; output?: unknown }[] = [];
    fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    let failed = false;
    await GoalService.run(quote.approvalId, payer.address, voucher, async (w, s, i) => {
        if (s === 'summarizer' && !failed) { failed = true; throw new TemporaryAgentError('Agent server returned 503'); }
        return fakeAgents(w, s, i);
    }, { ...fast, onEvent: (e) => events.push({ id: e.id, state: e.state, elapsedMs: e.elapsedMs, output: e.result?.output }) });
    assert.deepEqual(events.map((e) => `${e.id} ${e.state}`), [
        's1 running', 's1 done', 's2 running', 's2 retrying', 's2 done', 's3 running', 's3 done',
    ]);
    assert.ok(events.every((e) => e.elapsedMs >= 0));
    assert.equal(events[4].output, 'A summary.');
});

test('if the client goes away, the run stops and nothing is charged', async () => {
    const channel = fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    const client = new AbortController();
    const states: string[] = [];
    const result = await GoalService.run(quote.approvalId, payer.address, voucher, async (w, s, i) => {
        if (s === 'summarizer') { client.abort(); await sleep(20); }
        return fakeAgents(w, s, i);
    }, { ...fast, signal: client.signal, onEvent: (e) => states.push(`${e.id} ${e.state}`) });
    assert.equal(result.success, false);
    assert.match(result.error!, /connection was closed/);
    assert.equal(states.at(-1), 's2 stopped');
    assert.equal(channel.commits.length, 0);
});
