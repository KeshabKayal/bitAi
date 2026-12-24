import { Agent } from '../types';
import { ChannelService } from './ChannelService';
import { OrchestratorService, VoucherInput, WorkflowResult } from './OrchestratorService';
import { ApprovedStep, combineOutputs, ExecuteFn, ExecutorOptions, executePlan } from './PlanExecutor';
import { askAgentServer, availableServices, checkGoal, ModelCaller, PlannedServiceStep, planGoal, ServiceMap, validatePlan } from './PlannerService';
import { limited } from './PlanLimit';
import { PlanStore } from './PlanStore';
import { RunRecorder } from './RunStore';

/**
 * Goal -> plan -> approval -> paid run. Every amount is worked out here from the agent
 * registry; the client sends ids and a signature, the model only names services.
 */

interface StoredPlan {
    goal: string;
    steps: ApprovedStep[];
}

interface Approval extends StoredPlan {
    payer: string;
    channelId: string;
    totalWei: string;
}

export interface PlanView {
    feasible: true;
    planId: string;
    goal: string;
    steps: ApprovedStep[];
    totalUsd: number;
    totalWei: string;
}

const total = (steps: ApprovedStep[]) => steps.reduce((sum, s) => sum + BigInt(s.priceWei), 0n);

function costsAtMost(agent: Agent, service: string, maxWei: bigint): boolean {
    try {
        return OrchestratorService.priceFor(agent, service).priceWei <= maxWei;
    } catch {
        return false;
    }
}

/** Approved fallbacks that are still active and still cost no more than the approved price. */
async function usableFallbacks(step: ApprovedStep): Promise<string[]> {
    const ranked = await OrchestratorService.rankAgents(step.service);
    return step.fallbacks.filter((w) => ranked.some((a) => a.wallet === w && costsAtMost(a, step.service, BigInt(step.priceWei))));
}

/**
 * Take a step out. Steps that used its output take its input instead when the kinds fit
 * (page -> summary -> translation becomes page -> translation); otherwise they go too.
 */
export function withoutStep<T extends PlannedServiceStep>(steps: T[], id: string, services: ServiceMap): T[] {
    const removed = steps.find((s) => s.id === id);
    if (!removed) throw new Error('That step is not in the plan');
    let rest = steps.filter((s) => s !== removed);
    for (const dependent of rest.filter((s) => s.input.from === id)) {
        const inherits = removed.input.from !== 'user'
            ? services[dependent.service]?.accepts.includes('text')
            // The removed step read the goal directly; only the same kind of service can take that over
            : services[removed.service]?.accepts.some((k) => services[dependent.service]?.accepts.includes(k));
        if (inherits) rest = rest.map((s) => (s === dependent ? { ...s, input: removed.input } : s));
        else rest = dropWithDependents(rest, dependent.id);
    }
    return rest;
}

/** Remove a step whose source is gone, together with everything downstream of it. */
function dropWithDependents<T extends PlannedServiceStep>(steps: T[], id: string): T[] {
    let rest = steps.filter((s) => s.id !== id);
    for (const dependent of steps.filter((s) => s.input.from === id)) rest = dropWithDependents(rest, dependent.id);
    return rest;
}

export class GoalService {
    static async createPlan(goal: unknown, callModel: ModelCaller = askAgentServer): Promise<PlanView | { feasible: false; reason: string }> {
        const text = checkGoal(goal);
        const plan = await planGoal(text, limited(callModel));
        return plan.feasible ? this.storePlan(text, plan.steps) : plan;
    }

    /** A plan with its agents that is not stored, so it can't be approved or charged (free trial). */
    static async previewPlan(goal: string, callModel: ModelCaller = askAgentServer): Promise<{ feasible: true; steps: ApprovedStep[] } | { feasible: false; reason: string }> {
        const plan = await planGoal(goal, limited(callModel));
        return plan.feasible ? { feasible: true, steps: await this.pinAgents(plan.steps) } : plan;
    }

    static async removeStep(planId: unknown, stepId: unknown): Promise<PlanView> {
        const plan = await PlanStore.load<StoredPlan>('plan', planId);
        const services = await availableServices();
        const steps = withoutStep(plan.steps, String(stepId), services);
        if (steps.length === 0) throw new Error('That is the last step. Cancel the plan instead.');
        validatePlan({ feasible: true, steps }, plan.goal, services);
        return this.storePlan(plan.goal, steps);
    }

    /** Keep the priced plan server-side; the client only gets its id. */
    private static async storePlan(goal: string, steps: PlannedServiceStep[]): Promise<PlanView> {
        const priced = await this.pinAgents(steps);
        const planId = await PlanStore.save('plan', { goal, steps: priced } satisfies StoredPlan);
        return this.view(planId, goal, priced);
    }

    /** Pin the best agent, its registry price and the allowed fallbacks to each step. */
    private static async pinAgents(steps: PlannedServiceStep[]): Promise<ApprovedStep[]> {
        const priced: ApprovedStep[] = [];
        for (const { id, service, input, targetLanguage } of steps) {
            const [agent, ...others] = await OrchestratorService.rankAgents(service);
            if (!agent) throw new Error(`No agents available for ${service}`);
            const { priceUsd, priceWei } = OrchestratorService.priceFor(agent, service);
            // Fallbacks are fixed now, with the plan
            const fallbacks = others.filter((a) => costsAtMost(a, service, priceWei)).map((a) => a.wallet);
            priced.push({ id, service, input, targetLanguage, agentWallet: agent.wallet, fallbacks, priceUsd, priceWei: priceWei.toString() });
        }
        return priced;
    }

    private static view(planId: string, goal: string, steps: ApprovedStep[]): PlanView {
        return {
            feasible: true,
            planId,
            goal,
            steps,
            totalUsd: Math.round(steps.reduce((sum, s) => sum + s.priceUsd, 0) * 1e6) / 1e6,
            totalWei: total(steps).toString(),
        };
    }

    /** Registry price of every pinned agent now. Refuses if anything changed since the user saw the plan. */
    private static async recalculate(steps: ApprovedStep[]): Promise<bigint> {
        let sum = 0n;
        for (const step of steps) {
            const agent = (await OrchestratorService.rankAgents(step.service)).find((a) => a.wallet === step.agentWallet);
            if (!agent) throw new Error(`The agent for ${step.service} is no longer available. Make a new plan.`);
            const { priceWei } = OrchestratorService.priceFor(agent, step.service);
            if (priceWei !== BigInt(step.priceWei)) throw new Error(`The price of ${step.service} changed. Make a new plan.`);
            sum += priceWei;
        }
        return sum;
    }

    /** The user approved the plan as shown: price it again and return the one voucher to sign. */
    static async approve(planId: unknown, payer: string, channelId: string) {
        const plan = await PlanStore.load<StoredPlan>('plan', planId);
        const totalWei = await this.recalculate(plan.steps);
        const quote = await ChannelService.quote(channelId, payer, totalWei);
        const approval: Approval = { ...plan, payer, channelId, totalWei: totalWei.toString() };
        const approvalId = await PlanStore.save('approval', approval);
        return {
            ...quote,
            approvalId,
            steps: plan.steps.map((s) => ({ serviceType: s.service, agentWallet: s.agentWallet, priceUsd: s.priceUsd, priceWei: s.priceWei })),
        };
    }

    /**
     * Run exactly the approved plan. The client sends the approval id and the signed voucher only.
     * Once the voucher is verified and the first step starts, the run no longer depends on the
     * client: it finishes, is charged by the normal rule, and its result is saved (RunStore).
     */
    static async run(approvalId: unknown, payer: string, voucher: VoucherInput | undefined, execute?: ExecuteFn, options: Omit<ExecutorOptions, 'signal'> = {}): Promise<WorkflowResult> {
        const approval = await PlanStore.load<Approval>('approval', approvalId);
        if (approval.payer.toLowerCase() !== String(payer).toLowerCase()) throw new Error('This plan was approved by a different wallet');
        let recorder: RunRecorder | undefined;
        const result = await OrchestratorService.runPaid(approval.payer, approval.channelId, voucher, async () => {
            const totalWei = await this.recalculate(approval.steps);
            for (const step of approval.steps) step.fallbacks = await usableFallbacks(step);
            return {
                totalWei,
                run: async (results) => {
                    const record = await RunRecorder.start(approvalId as string, approval.goal, approval.steps);
                    recorder = record;
                    await executePlan(approval.steps, results, {
                        execute,
                        ...options,
                        onEvent: (event) => { record.event(event); options.onEvent?.(event); },
                    });
                    await record.saved(); // never charge for outputs the user couldn't come back to
                },
                payments: (results) => approval.steps.map((s, i) => ({
                    agentWallet: results[i].agentWallet, amount: BigInt(s.priceWei), serviceType: s.service,
                })),
            };
        });
        if (result.success) result.finalOutput = combineOutputs(approval.steps, result.steps);
        await recorder?.finish(result);
        return result;
    }
}
