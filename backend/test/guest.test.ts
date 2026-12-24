// Free trial: limits enforced in Postgres, and no contact with channels or vouchers.
// The limit tests need a throwaway local Postgres:
//   docker run -d --rm --name rc-test-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=rc -p 127.0.0.1:55432:5432 postgres:15-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/rc npm test
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config';
import { ChannelService } from '../src/services/ChannelService';
import { getSQL, initDatabase, SqlClient } from '../src/services/DatabaseService';
import { GuestTrialService, TRIAL_LIMITS, TrialLimitError, visitorId } from '../src/services/GuestTrialService';
import { TemporaryAgentError } from '../src/services/AgentService';
import { clientKey } from '../src/utils/clientIp';
import { fakeAgents, GOAL, model, ok, seed, THREE_STEPS } from './helpers';

const DB = process.env.TEST_DATABASE_URL || '';
const skip = DB ? (/@(localhost|127\.0\.0\.1)[:/]/.test(DB) ? false : 'TEST_DATABASE_URL must be a local throwaway database') : 'set TEST_DATABASE_URL to run';
let sql: SqlClient;

before(async () => {
    config.databaseUrl = '';
    await seed(); // the agent registry stays in memory
    if (skip) return;
    config.databaseUrl = DB;
    config.databaseDriver = 'pg';
    await initDatabase();
    sql = getSQL()!;
});
beforeEach(async () => {
    if (!skip) await sql`DELETE FROM guest_trial_usage`;
});
afterEach(() => mock.restoreAll());
after(() => {
    // The pg pool would keep the process alive for its idle timeout
    setTimeout(() => process.exit(), 200).unref();
});

const limited = (e: unknown) => e instanceof TrialLimitError;

test('one visitor is one key: ports, IPv4-mapped and IPv6 /64 are folded together', () => {
    assert.equal(clientKey('203.0.113.7:50123'), '203.0.113.7');
    assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(clientKey('[2001:db8:1:2::9]:443'), clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
    assert.notEqual(clientKey('2001:db8:1:2::9'), clientKey('2001:db8:1:3::9'));
    assert.equal(clientKey(undefined), 'unknown');
    assert.ok(!visitorId('203.0.113.7').includes('203'));
});

test('2 runs per visitor per day', { skip }, async () => {
    await GuestTrialService.reserve('203.0.113.7:1111');
    assert.equal((await GuestTrialService.status('203.0.113.7')).runsLeft, 1);
    await GuestTrialService.reserve('203.0.113.7:2222');
    await assert.rejects(GuestTrialService.reserve('203.0.113.7:3333'), limited);
    assert.equal((await GuestTrialService.status('203.0.113.7')).runsLeft, 0);
    await GuestTrialService.reserve('203.0.113.8'); // someone else still can
});

test('30 runs per day in total, also under 60 parallel requests', { skip }, async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => GuestTrialService.reserve(`198.51.100.${i}`)));
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, TRIAL_LIMITS.runsTotal);
    assert.ok(outcomes.every((o) => o.status === 'fulfilled' || limited(o.reason)));
    await assert.rejects(GuestTrialService.reserve('192.0.2.1'), /All free trial runs/);
    // A visitor turned away by the total keeps their own runs
    const [row] = await sql`SELECT runs FROM guest_trial_usage WHERE visitor = ${visitorId('192.0.2.1')}`;
    assert.equal(row.runs, 0);
});

test('parallel requests from one visitor get at most 2 runs', { skip }, async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, () => GuestTrialService.reserve('203.0.113.9')));
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 2);
});

test('the limits reset the next day', { skip }, async () => {
    await sql`INSERT INTO guest_trial_usage (day, visitor, runs) VALUES ((NOW() AT TIME ZONE 'UTC')::date - 1, ${visitorId('203.0.113.7')}, 2)`;
    assert.equal((await GuestTrialService.status('203.0.113.7')).runsLeft, 2);
    await GuestTrialService.reserve('203.0.113.7');
});

test('a run returns every output for free and never touches channels or vouchers', async () => {
    const touched: string[] = [];
    for (const name of Object.getOwnPropertyNames(ChannelService)) {
        if (typeof (ChannelService as never)[name] === 'function') {
            mock.method(ChannelService, name as never, (() => { touched.push(name); throw new Error(name); }) as never);
        }
    }
    let released = false;
    let planned: unknown[] = [];
    const result = await GuestTrialService.run(GOAL, async () => { released = true; }, {
        callModel: model(THREE_STEPS),
        execute: fakeAgents,
        onPlan: (steps) => { planned = steps as unknown[]; },
    });
    assert.ok(result.success, result.error);
    assert.equal(planned.length, 3);
    assert.equal(result.steps.length, 3);
    assert.ok(result.finalOutput);
    assert.equal(result.charged, false);
    assert.equal(result.totalCost, 0);
    assert.ok(result.steps.every((s) => s.cost === 0));
    assert.equal(released, false);
    assert.deepEqual(touched, []);
});

test('small input: long goals, long plans and long pages are cut or refused', async () => {
    await assert.rejects(GuestTrialService.run('x'.repeat(301), async () => {}, { callModel: model(THREE_STEPS) }), /too long/);
    const four = { ...THREE_STEPS, steps: [...THREE_STEPS.steps, { id: 's4', service: 'summarizer', input: { from: 's3' } }] };
    let released = 0;
    await assert.rejects(GuestTrialService.run(GOAL, async () => { released++; }, { callModel: model(four) }), /allows 3/);
    assert.equal(released, 1);
    let longest = 0;
    const result = await GuestTrialService.run(GOAL, async () => {}, {
        callModel: model(THREE_STEPS),
        execute: async (w, s, i) => {
            longest = Math.max(longest, JSON.stringify(i).length);
            return s === 'scraper' ? ok({ title: 'T', content: 'a'.repeat(50_000) }, 0.02) : fakeAgents(w, s, i);
        },
    });
    assert.ok(result.success);
    assert.ok(longest < TRIAL_LIMITS.inputLength + 100);
});

test('an infeasible goal gives the run back; a model outage is an error, not a demo response', async () => {
    let released = 0;
    await assert.rejects(GuestTrialService.run(GOAL, async () => { released++; }, { callModel: model({ feasible: false, reason: 'No French.' }) }), /No French/);
    assert.equal(released, 1);
    const result = await GuestTrialService.run(GOAL, async () => { released++; }, {
        callModel: model(THREE_STEPS),
        retryDelayMs: 1,
        execute: async (w, s, i) => {
            if (s === 'scraper') return fakeAgents(w, s, i);
            throw new TemporaryAgentError('The AI model is unavailable', { success: true, output: 'demo', cost: 0, duration: 1, demo: true });
        },
    });
    assert.equal(result.success, false);
    assert.match(result.error!, /model is unavailable/);
    assert.equal(released, 1);
});
