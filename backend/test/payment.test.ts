// Approval and payment: the server works out every amount; neither the client nor the model can.
// Run: npm test
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { AgentService } from '../src/services/AgentService';
import { GoalService, withoutStep } from '../src/services/GoalService';
import { availableServices } from '../src/services/PlannerService';
import { approveAndSign, CHANNEL_ID, fakeAgents, fakeChannel, ok, payer, planFor, seed, THREE_STEPS, THREE_STEPS_WEI } from './helpers';

beforeEach(seed);
afterEach(() => mock.restoreAll());

test('the plan is priced from the registry, and one voucher covers the exact total', async () => {
    const channel = fakeChannel();
    const plan = await planFor();
    assert.equal(plan.totalWei, THREE_STEPS_WEI.toString());
    assert.equal(plan.totalUsd, 0.1);
    assert.deepEqual(plan.steps.map((s) => s.priceUsd), [0.02, 0.03, 0.05]);

    const { quote, voucher } = await approveAndSign(plan.planId);
    assert.equal(quote.amount, THREE_STEPS_WEI.toString());
    const result = await GoalService.run(quote.approvalId, payer.address, voucher, fakeAgents);
    assert.ok(result.success, result.error);
    assert.equal(result.charged, true);
    assert.equal(channel.commits.length, 1);
    assert.equal(channel.spent, THREE_STEPS_WEI);
    assert.deepEqual(channel.commits[0].payments.map((p) => p.amount), [20_000_000_000_000n, 30_000_000_000_000n, 50_000_000_000_000n]);
});

test('price tampering: a voucher for less, more, or signed by someone else runs nothing', async () => {
    const channel = fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    let ran = 0;
    const execute: typeof fakeAgents = (...args) => { ran++; return fakeAgents(...args); };
    const { domain, types, message } = quote.typedData;
    for (const amount of ['0', '1', (THREE_STEPS_WEI - 1n).toString(), (THREE_STEPS_WEI + 1n).toString()]) {
        const signature = await payer.signTypedData(domain, types, { ...message, cumulativeAmount: amount });
        const result = await GoalService.run(quote.approvalId, payer.address, { cumulativeAmount: amount, signature }, execute);
        assert.equal(result.success, false, `cumulative ${amount}`);
    }
    // Right amount, wrong signer; right signature, relabelled amount
    const stranger = ethers.Wallet.createRandom();
    const forged = await stranger.signTypedData(domain, types, message);
    assert.match((await GoalService.run(quote.approvalId, payer.address, { cumulativeAmount: quote.cumulativeAmount, signature: forged }, execute)).error!, /not signed by the channel payer/);
    assert.equal((await GoalService.run(quote.approvalId, payer.address, { ...voucher, cumulativeAmount: '1' }, execute)).success, false);
    assert.equal(ran, 0);
    assert.equal(channel.spent, 0n);
});

test('price tampering: prices or agents in the model reply never reach the plan', async () => {
    const tampered = { ...THREE_STEPS, steps: THREE_STEPS.steps.map((s) => ({ ...s, priceWei: '1' })) };
    await assert.rejects(planFor(tampered), /Unexpected field "priceWei"/);
});

test('an approval belongs to one wallet, and ids cannot be guessed or mixed up', async () => {
    fakeChannel();
    const plan = await planFor();
    const { quote, voucher } = await approveAndSign(plan.planId);
    await assert.rejects(GoalService.run(quote.approvalId, ethers.Wallet.createRandom().address, voucher, fakeAgents), /different wallet/);
    await assert.rejects(GoalService.run(plan.planId, payer.address, voucher, fakeAgents), /expired or does not exist/);
    await assert.rejects(GoalService.run({ $ne: null }, payer.address, voucher, fakeAgents), /expired or does not exist/);
});

test('a price change after approval stops the run before any agent works', async () => {
    const channel = fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    const [summarizer] = await AgentService.getByServiceType('summarizer');
    const original = summarizer.pricing[0].priceUsdc;
    summarizer.pricing[0].priceUsdc = 0.3;
    try {
        const result = await GoalService.run(quote.approvalId, payer.address, voucher, async () => assert.fail('no agent may run'));
        assert.match(result.error!, /price of summarizer changed/);
        assert.equal(channel.spent, 0n);
    } finally {
        summarizer.pricing[0].priceUsdc = original;
    }
});

test('a failed run or a demo response is not charged', async () => {
    const channel = fakeChannel();
    const { quote, voucher } = await approveAndSign((await planFor()).planId);
    const failed = await GoalService.run(quote.approvalId, payer.address, voucher, async (w, s, i) => {
        if (s === 'translation') throw new Error('bad input');
        return fakeAgents(w, s, i);
    });
    assert.equal(failed.success, false);
    assert.equal(failed.steps.length, 2);
    const second = await approveAndSign((await planFor()).planId); // one approval is one run
    const demo = await GoalService.run(second.quote.approvalId, payer.address, second.voucher, async (w, s, i) =>
        s === 'summarizer' ? { ...ok('First sentence.', 0), demo: true, demoReason: 'Gemini unavailable' } : fakeAgents(w, s, i));
    assert.equal(demo.success, true);
    assert.equal(demo.charged, false);
    assert.equal(demo.totalCost, 0);
    assert.equal(channel.commits.length, 0);
});

test('removing a step rewires or drops what depended on it, and lowers the total', async () => {
    fakeChannel();
    const plan = await planFor();
    const noSummary = await GoalService.removeStep(plan.planId, 's2');
    assert.deepEqual(noSummary.steps.map((s) => [s.service, s.input.from]), [['scraper', 'user'], ['translation', 's1']]);
    assert.equal(noSummary.totalWei, 70_000_000_000_000n.toString());
    // Without the page there is nothing to summarize or translate
    await assert.rejects(GoalService.removeStep(plan.planId, 's1'), /last step/);
    await assert.rejects(GoalService.removeStep(plan.planId, 's9'), /not in the plan/);
    // The stored plan is unchanged: the original can still be approved
    assert.equal((await GoalService.approve(plan.planId, payer.address, CHANNEL_ID)).amount, THREE_STEPS_WEI.toString());
    assert.deepEqual(withoutStep(plan.steps, 's3', await availableServices()).map((s) => s.id), ['s1', 's2']);
});
