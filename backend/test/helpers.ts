// Shared by the orchestrator tests: seeded agents, a fake channel around the real voucher
// verification, and a scripted planner model.
import { mock } from 'node:test';
import { ethers } from 'ethers';
import { config } from '../src/config';
import { AgentService } from '../src/services/AgentService';
import { ChannelService } from '../src/services/ChannelService';
import { GoalService, PlanView } from '../src/services/GoalService';

export const CHANNEL_ID = '0x' + 'ab'.repeat(32);
export const payer = new ethers.Wallet('0x' + '42'.repeat(32));
export const URL = 'https://example.com/article';
export const GOAL = `Summarize this article and translate it to Hindi: ${URL}`;

export const THREE_STEPS = {
    feasible: true,
    steps: [
        { id: 's1', service: 'scraper', input: { from: 'user', value: URL } },
        { id: 's2', service: 'summarizer', input: { from: 's1' } },
        { id: 's3', service: 'translation', input: { from: 's2' }, targetLanguage: 'Hindi' },
    ],
};
// Registry prices at the default WEI_PER_USD: 0.02 + 0.03 + 0.05
export const THREE_STEPS_WEI = 100_000_000_000_000n;

export const model = (reply: unknown) => async () => (typeof reply === 'string' ? reply : JSON.stringify(reply));

/** A channel with a deposit and committed vouchers; quote() reads it, commitVoucher() advances it. */
export function fakeChannel(deposit = ethers.parseEther('0.001')) {
    config.channelContract = '0x' + 'cc'.repeat(20);
    const state = { spent: 0n, commits: [] as { cumulative: bigint; payments: { agentWallet: string; amount: bigint; serviceType: string }[] }[] };
    mock.method(ChannelService, 'quote', async (channelId: string, from: string, amount: bigint) => {
        if (from.toLowerCase() !== payer.address.toLowerCase()) throw new Error('This payment channel does not belong to your wallet');
        const cumulative = state.spent + amount;
        if (cumulative > deposit) throw new Error('Insufficient channel balance');
        return {
            previousAmount: state.spent.toString(), amount: amount.toString(), cumulativeAmount: cumulative.toString(),
            typedData: ChannelService.voucherTypedData(channelId, cumulative),
        };
    });
    mock.method(ChannelService, 'commitVoucher', async (channelId: string, previous: string, cumulative: string, _sig: string, payments: never[]) => {
        if (BigInt(previous) !== state.spent) throw new Error('The channel changed during this run');
        state.spent = BigInt(cumulative);
        state.commits.push({ cumulative: state.spent, payments });
        return { channelId, balanceB: cumulative } as never;
    });
    return state;
}

export async function seed(): Promise<void> {
    await AgentService.seedCatalog();
}

export async function planFor(reply: unknown = THREE_STEPS, goal = GOAL): Promise<PlanView> {
    const plan = await GoalService.createPlan(goal, model(reply));
    if (!plan.feasible) throw new Error(`not feasible: ${plan.reason}`);
    return plan;
}

/** Approve the plan and sign its voucher, as the frontend does. */
export async function approveAndSign(planId: string, signer: ethers.Wallet = payer) {
    const quote = await GoalService.approve(planId, payer.address, CHANNEL_ID);
    const { domain, types, message } = quote.typedData;
    return { quote, voucher: { cumulativeAmount: quote.cumulativeAmount, signature: await signer.signTypedData(domain, types, message) } };
}

/** Stand-in agents: real shapes, no network. */
export const ok = (output: unknown, cost: number) => ({ success: true, output, cost, duration: 1 });
export async function fakeAgents(_wallet: string, service: string, input: unknown) {
    if (service === 'scraper') return ok({ url: URL, title: 'Title', content: 'Body.', word_count: 1, status: 'success' }, 0.02);
    if (service === 'summarizer') return ok('A summary.', 0.03);
    return ok(`अनुवाद ${JSON.stringify(input).length}`, 0.05);
}
