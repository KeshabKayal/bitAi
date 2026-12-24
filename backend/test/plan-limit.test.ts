// The daily limit on free planning. Runs in memory, and on Postgres when TEST_DATABASE_URL is set.
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { config } from '../src/config';
import orchestratorRouter from '../src/routes/orchestrator';
import { getSQL, initDatabase } from '../src/services/DatabaseService';
import { GoalService } from '../src/services/GoalService';
import { GuestTrialService } from '../src/services/GuestTrialService';
import { PLANS_PER_DAY, PlanCountError, PlanLimitError, PlannerUnavailableError } from '../src/services/PlanLimit';
import { InvalidPlanError } from '../src/services/PlannerService';
import { fakeAgents, GOAL, model, seed, THREE_STEPS } from './helpers';

const DB = process.env.TEST_DATABASE_URL || '';
const skip = /@(localhost|127\.0\.0\.1)[:/]/.test(DB) ? false : 'set TEST_DATABASE_URL (local, throwaway) to run';
const isLimit = (e: unknown) => e instanceof PlanLimitError;
let calls = 0;
const counting = (reply: unknown = THREE_STEPS) => async () => { calls++; return JSON.stringify(reply); };
const plansToday = async () => Number((await getSQL()!`SELECT plans FROM plan_usage WHERE day = (NOW() AT TIME ZONE 'UTC')::date`)[0]?.plans ?? 0);
const setPlans = async (n: number) => {
    const sql = getSQL()!;
    await sql`DELETE FROM plan_usage`;
    await sql`INSERT INTO plan_usage (day, plans) VALUES ((NOW() AT TIME ZONE 'UTC')::date, ${n})`;
};

before(async () => {
    config.databaseUrl = '';
    await seed();
});
after(() => { setTimeout(() => process.exit(), 200).unref(); });

test('without a database the limit is kept in memory', async () => {
    for (let i = 0; i < PLANS_PER_DAY; i++) await GoalService.createPlan(GOAL, counting());
    calls = 0;
    await assert.rejects(GoalService.createPlan(GOAL, counting()), isLimit);
    assert.equal(calls, 0, 'the model is not called');
});

test('connect to Postgres', { skip }, async () => {
    config.databaseUrl = DB;
    config.databaseDriver = 'pg';
    await initDatabase();
});

test('exactly 100 plans a day, also under parallel requests', { skip }, async () => {
    await setPlans(PLANS_PER_DAY - 5);
    calls = 0;
    const outcomes = await Promise.allSettled(Array.from({ length: 25 }, () => GoalService.createPlan(GOAL, counting())));
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 5);
    assert.ok(outcomes.every((o) => o.status === 'fulfilled' || isLimit(o.reason)));
    assert.equal(calls, 5);
    assert.equal(await plansToday(), PLANS_PER_DAY);
});

test('goals that cannot be done and invalid replies count; an outage does not', { skip }, async () => {
    await setPlans(0);
    await GoalService.createPlan(GOAL, model({ feasible: false, reason: 'no' }));
    await assert.rejects(GoalService.createPlan(GOAL, model('nonsense')), InvalidPlanError);
    await assert.rejects(GoalService.createPlan('', counting()), /Type a goal/);
    assert.equal(await plansToday(), 2);
    await assert.rejects(GoalService.createPlan(GOAL, async () => { throw new PlannerUnavailableError('down'); }), /down/);
    assert.equal(await plansToday(), 2);
});

test('the free trial counts too, and gives its run back when planning is closed', { skip }, async () => {
    await setPlans(PLANS_PER_DAY - 1);
    let released = 0;
    const trial = () => GuestTrialService.run(GOAL, async () => { released++; }, { callModel: counting(), execute: fakeAgents });
    assert.ok((await trial()).success);
    await assert.rejects(trial(), isLimit);
    assert.equal(released, 1);
});

test('planning opens again the next day', { skip }, async () => {
    const sql = getSQL()!;
    await sql`DELETE FROM plan_usage`;
    await sql`INSERT INTO plan_usage (day, plans) VALUES ((NOW() AT TIME ZONE 'UTC')::date - 1, ${PLANS_PER_DAY})`;
    assert.ok((await GoalService.createPlan(GOAL, counting())).feasible);
});

test('the API answers 429 with a clear message; approved plans are not affected', { skip }, async () => {
    await setPlans(PLANS_PER_DAY - 1);
    const plan = await GoalService.createPlan(GOAL, counting());
    assert.ok(plan.feasible);
    const app = express().use(express.json()).use('/api/orchestrator', orchestratorRouter);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/orchestrator/plan`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal: GOAL }),
    });
    const body = (await res.json()) as { error: string };
    server.close();
    assert.equal(res.status, 429);
    assert.match(body.error, /100 free plans are used up.*00:00 UTC.*Workflow tab/);
    assert.equal((await GoalService.removeStep(plan.planId, 's3')).steps.length, 2);
});

test('if the count cannot be kept, planning stays closed', { skip }, async () => {
    const sql = getSQL()!;
    await sql`ALTER TABLE plan_usage RENAME TO plan_usage_gone`;
    calls = 0;
    try {
        await assert.rejects(GoalService.createPlan(GOAL, counting()), PlanCountError);
        assert.equal(calls, 0);
    } finally {
        await sql`ALTER TABLE plan_usage_gone RENAME TO plan_usage`;
        await sql`DELETE FROM plan_usage`;
    }
});
