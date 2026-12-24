// Unit tests for goal planning: the model's reply is untrusted and checked in code.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE_CAPABILITIES } from '../src/config/agentCatalog';
import { InvalidPlanError, parseModelPlan, planGoal, PlannedServiceStep, ServiceMap } from '../src/services/PlannerService';

const { scraper, summarizer, translation, pdf_loader } = SERVICE_CAPABILITIES;
const SERVICES: ServiceMap = { scraper, summarizer, translation };
const URL = 'https://example.com/article';
const GOAL = `Summarize this article and translate it to Hindi: ${URL}`;

const scrape = { id: 's1', service: 'scraper', input: { from: 'user', value: URL } };
const summarize = { id: 's2', service: 'summarizer', input: { from: 's1' } };
const translate = { id: 's3', service: 'translation', input: { from: 's2' }, targetLanguage: 'Hindi' };

const plan = (reply: unknown, goal = GOAL, services = SERVICES) =>
    planGoal(goal, async () => (typeof reply === 'string' ? reply : JSON.stringify(reply)), services);
const steps = (...s: unknown[]) => ({ feasible: true, steps: s });
const rejects = (reply: unknown, pattern: RegExp, goal = GOAL, services = SERVICES) =>
    assert.rejects(plan(reply, goal, services), (e: Error) => e instanceof InvalidPlanError && pattern.test(e.message), JSON.stringify(reply));

test('a valid 3-step plan passes, also inside a code fence', async () => {
    const result = await plan(steps(scrape, summarize, translate));
    assert.ok(result.feasible);
    assert.deepEqual(result.steps.map((s) => s.service), ['scraper', 'summarizer', 'translation']);
    const fenced = await plan('```json\n' + JSON.stringify(steps(scrape, summarize)) + '\n```');
    assert.ok(fenced.feasible);
});

test('independent steps on the same source are allowed (they can run in parallel)', async () => {
    const result = await plan(steps(scrape, summarize, { ...translate, input: { from: 's1' } }));
    assert.ok(result.feasible);
    assert.deepEqual(result.steps.map((s: PlannedServiceStep) => s.input.from), ['user', 's1', 's1']);
});

test('an infeasible goal is reported with the reason, not forced into a plan', async () => {
    const result = await plan({ feasible: false, reason: 'No agent can translate to French.', steps: [] });
    assert.deepEqual(result, { feasible: false, reason: 'No agent can translate to French.' });
    const noReason = await plan({ feasible: false });
    assert.ok(!noReason.feasible && noReason.reason.length > 0);
    const noAgents = await plan(steps(scrape), GOAL, {});
    assert.ok(!noAgents.feasible);
});

test('invalid model output is refused', async () => {
    await rejects('Sure! Here is your plan: scrape, then summarize.', /valid JSON/);
    await rejects('', /empty reply/);
    await rejects('[]', /JSON object/);
    await rejects({ steps: [scrape] }, /"feasible"/);
    await rejects({ feasible: 'yes', steps: [scrape] }, /"feasible"/);
    await rejects({ feasible: true, steps: 'scraper' }, /must be a list/);
    await rejects(steps('scraper'), /must be an object/);
    await rejects(steps({ ...scrape, id: 'first' }), /invalid id/);
    await rejects(steps({ ...scrape, input: URL }), /invalid input/);
    await rejects(steps({ ...scrape, input: { from: 'user' } }), /no input value/);
    assert.throws(() => parseModelPlan(undefined as unknown as string), InvalidPlanError);
});

test('prices, agents and other extra fields from the model are refused', async () => {
    await rejects(steps({ ...scrape, price: 0 }), /Unexpected field "price"/);
    await rejects(steps({ ...scrape, agentWallet: '0x' + '66'.repeat(20) }), /Unexpected field "agentWallet"/);
    await rejects({ ...steps(scrape), total: '0' }, /Unexpected field "total"/);
    await rejects(steps({ ...scrape, input: { from: 'user', value: URL, method: 'POST' } }), /Unexpected field "method"/);
});

test('unknown services and incompatible inputs are refused', async () => {
    await rejects(steps({ ...scrape, service: 'image_gen' }), /Unknown or unavailable service/);
    await rejects(steps({ ...scrape, service: 'constructor' }), /Unknown or unavailable service/);
    await rejects(steps(scrape, summarize, { id: 's3', service: 'scraper', input: { from: 's2' } }), /scraper needs url input/);
    await rejects(steps({ id: 's1', service: 'scraper', input: { from: 'user', value: 'this article' } }), /scraper needs url/);
    await rejects(steps({ id: 's1', service: 'summarizer', input: { from: 'user', value: URL } }), /summarizer needs text/);
    await rejects(steps({ id: 's1', service: 'pdf_loader', input: { from: 'user', value: 'article' } }), /pdf_loader needs file/,
        GOAL, { ...SERVICES, pdf_loader });
    await rejects(steps(scrape, { ...translate, input: { from: 's1' }, targetLanguage: 'French' }), /needs a target language/);
    await rejects(steps(scrape, { ...summarize, targetLanguage: 'Hindi' }), /takes no target language/);
});

test('invalid order, cycles and duplicate ids are refused', async () => {
    await rejects(steps(summarize, scrape), /not an earlier step/);
    await rejects(steps(scrape, { ...summarize, input: { from: 's2' } }), /not an earlier step/);
    await rejects(steps(scrape, { ...summarize, id: 's1' }), /Duplicate step id/);
});

test('the input must come from the goal: the model cannot invent a URL', async () => {
    await rejects(steps({ ...scrape, input: { from: 'user', value: 'https://evil.example/x' } }), /not part of your goal/);
});

test('0 steps and more than 5 steps are refused', async () => {
    await rejects(steps(), /no steps/);
    const many = [scrape, ...[2, 3, 4, 5, 6].map((n) => ({ id: `s${n}`, service: 'summarizer', input: { from: `s${n - 1}` } }))];
    await rejects(steps(...many), /maximum is 5/);
    assert.ok((await plan(steps(...many.slice(0, 5)))).feasible);
});
