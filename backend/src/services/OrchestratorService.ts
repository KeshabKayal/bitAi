import { AgentService, ExecutionResult } from './AgentService';
import { PaymentService, RevenueShareService } from './PaymentService';
import { TransactionLogger } from './TransactionLogger';
import { ChannelService } from './ChannelService';
import { Agent, ContributionMetrics, PaymentChannel } from '../types';

// Workflow step definition
export interface WorkflowStep {
    serviceType: string;
    input: unknown;
    agentWallet?: string; // Optional: specify agent, otherwise auto-select cheapest
}

// Workflow execution result
export interface WorkflowResult {
    success: boolean;
    steps: StepResult[];
    finalOutput?: string;       // planned runs: the last outputs combined into one text
    totalCost: number;
    totalDuration: number;
    charged?: boolean;          // false when a demo response made the run free
    channel?: PaymentChannel;   // channel state after the voucher was committed
    revenueDistribution?: {
        participants: { wallet: string; share: number; payment: number }[];
    };
    settlement?: {
        autoSettled: boolean;
        channelId: string;
        status: string;
        txHash?: string;
        explorerUrl?: string;
        error?: string;
    };
    error?: string;
}

export interface StepResult {
    step: number;
    serviceType: string;
    agentWallet: string;
    input: unknown;
    output: unknown;
    cost: number;
    duration: number;
    outputSizeBytes: number;
    metrics?: ContributionMetrics;
    demo?: boolean;       // DEMO_MODE fallback (Gemini unavailable); not charged
    demoReason?: string;
    attempts?: number;       // 1 = worked first time
    fallbackFrom?: string;   // the approved agent, when another one had to do the step
}

export interface VoucherInput {
    cumulativeAmount: string; // wei, decimal string
    signature: string;        // payer's EIP-712 signature
}

interface PlannedStep {
    serviceType: string;
    agent: Agent;
    priceUsd: number;
    priceWei: bigint;
}

export interface PreparedRun {
    totalWei: bigint;                                 // recalculated from the registry
    run: (results: StepResult[]) => Promise<void>;    // appends to results; throws on failure
    payments: (results: StepResult[]) => { agentWallet: string; amount: bigint; serviceType: string }[];
}

export class OrchestratorService {
    /** Active agents for a service, best first: cheapest, then highest reputation. */
    static async rankAgents(serviceType: string): Promise<Agent[]> {
        const price = (a: Agent) => a.pricing.find((p) => p.serviceType === serviceType)?.priceUsdc ?? Infinity;
        return (await AgentService.getByServiceType(serviceType)).sort((a, b) => {
            if (price(a) !== price(b)) return price(a) - price(b);
            return b.reputation - a.reputation || a.wallet.localeCompare(b.wallet);
        });
    }

    /** The registry's price for an agent's service. Amounts only ever come from here. */
    static priceFor(agent: Agent, serviceType: string): { priceUsd: number; priceWei: bigint } {
        const priceUsd = Number(agent.pricing.find((p) => p.serviceType === serviceType)?.priceUsdc);
        try {
            return { priceUsd, priceWei: PaymentService.priceToWei(priceUsd) };
        } catch (error) {
            throw new Error(`Agent ${agent.wallet} has no valid price for ${serviceType}: ${error instanceof Error ? error.message : error}`);
        }
    }

    /** Pick an agent for each step (the one named, else cheapest then highest reputation). */
    static async planWorkflow(workflowSteps: WorkflowStep[]): Promise<{ steps: PlannedStep[]; totalWei: bigint }> {
        if (!Array.isArray(workflowSteps) || workflowSteps.length === 0) throw new Error('A workflow needs at least one step');
        if (workflowSteps.length > 5) throw new Error('A workflow can have at most 5 steps');

        const steps: PlannedStep[] = [];
        for (const step of workflowSteps) {
            let agent: Agent | null;
            if (step.agentWallet) {
                agent = await AgentService.getByWallet(step.agentWallet);
                if (!agent) throw new Error(`Agent ${step.agentWallet} not found`);
                if (!agent.services.some((s) => s.type === step.serviceType)) {
                    throw new Error(`Agent does not provide ${step.serviceType}`);
                }
            } else {
                agent = (await this.rankAgents(step.serviceType))[0];
                if (!agent) throw new Error(`No agents available for ${step.serviceType}`);
            }
            steps.push({ serviceType: step.serviceType, agent, ...this.priceFor(agent, step.serviceType) });
        }
        return { steps, totalWei: steps.reduce((sum, s) => sum + s.priceWei, 0n) };
    }

    /** Price a workflow and return the EIP-712 voucher the payer must sign for it. */
    static async quoteWorkflow(payer: string, channelId: string, workflowSteps: WorkflowStep[]) {
        const plan = await this.planWorkflow(workflowSteps);
        const quote = await ChannelService.quote(channelId, payer, plan.totalWei);
        return {
            ...quote,
            steps: plan.steps.map((s) => ({
                serviceType: s.serviceType,
                agentWallet: s.agent.wallet,
                priceUsd: s.priceUsd,
                priceWei: s.priceWei.toString(),
            })),
        };
    }

    /**
     * Run a manually built workflow: each step gets the previous step's output.
     */
    static async executeWorkflow(
        payer: string,
        workflowSteps: WorkflowStep[],
        channelId: string | undefined,
        voucher: VoucherInput | undefined
    ): Promise<WorkflowResult> {
        return this.runPaid(payer, channelId, voucher, async () => {
            const plan = await this.planWorkflow(workflowSteps);
            return {
                totalWei: plan.totalWei,
                run: async (results) => {
                    let previousOutput: unknown = null;
                    for (let i = 0; i < plan.steps.length; i++) {
                        const planned = plan.steps[i];
                        const stepStart = Date.now();
                        const stepInput = i === 0 ? workflowSteps[i].input : previousOutput;
                        const execution = await AgentService.execute(planned.agent.wallet, planned.serviceType, stepInput);
                        await AgentService.updateReputation(planned.agent.wallet, 10);
                        results.push(this.stepResult(i + 1, planned.serviceType, planned.agent.wallet, stepInput, execution, Date.now() - stepStart));
                        previousOutput = execution.output;
                    }
                },
                payments: () => plan.steps.map((s) => ({ agentWallet: s.agent.wallet, amount: s.priceWei, serviceType: s.serviceType })),
            };
        });
    }

    static stepResult(step: number, serviceType: string, agentWallet: string, input: unknown, execution: ExecutionResult, duration: number): StepResult {
        const outputSizeBytes = new TextEncoder().encode(JSON.stringify(execution.output) ?? '').length;
        return {
            step,
            serviceType,
            agentWallet,
            input,
            output: execution.output,
            cost: execution.cost,
            duration,
            outputSizeBytes,
            metrics: RevenueShareService.createMetrics(serviceType, duration, outputSizeBytes, 1.0),
            demo: execution.demo,
            demoReason: execution.demoReason,
        };
    }

    /**
     * Shared payment flow for every paid run. The voucher is verified BEFORE any agent runs, for
     * exactly the total `prepare` computes from the registry, and committed only if every step
     * succeeds with a real (non-demo) result; otherwise the run is free and the voucher is
     * discarded, so the keeper can never submit it.
     */
    static async runPaid(
        payer: string,
        channelId: string | undefined,
        voucher: VoucherInput | undefined,
        prepare: () => Promise<PreparedRun>
    ): Promise<WorkflowResult> {
        const refuse = (error: string): WorkflowResult => ({ success: false, steps: [], totalCost: 0, totalDuration: 0, error });
        if (!channelId) return refuse('A funded payment channel is required. Open one in the Wallet tab.');
        if (!voucher?.signature || !voucher.cumulativeAmount) return refuse('A signed payment voucher is required for this run');
        if (!ChannelService.tryLock(channelId)) return refuse('Another paid run is in progress on this channel; try again when it finishes');

        const results: StepResult[] = [];
        const startTime = Date.now();
        console.log(`\n[Orchestrator] Paid run, payer ${payer.slice(0, 10)}...`);

        try {
            // 1. Price the run from the registry and verify payment before doing any work
            const prepared = await prepare();
            const verified = await ChannelService.verifyVoucher(channelId, payer, prepared.totalWei, voucher.cumulativeAmount, voucher.signature);
            console.log(`[Orchestrator] Voucher verified: cumulative ${voucher.cumulativeAmount} wei`);

            // 2. Run the steps
            await prepared.run(results);
            let totalCost = results.reduce((sum, r) => sum + r.cost, 0);

            // 3. Commit the voucher only for a fully real, successful run
            const anyDemo = results.some((r) => r.demo);
            let channelState;
            if (anyDemo) {
                totalCost = 0;
                results.forEach((r) => { r.cost = 0; });
                console.log('[Orchestrator] Run included a demo response: voucher discarded, run is free');
            } else {
                channelState = await ChannelService.commitVoucher(
                    channelId,
                    verified.previousAmount,
                    voucher.cumulativeAmount,
                    verified.signature,
                    prepared.payments(results)
                );
            }

            const workflowDuration = Date.now() - startTime;
            const distribution = RevenueShareService.distributePayments(
                'workflow-' + Date.now(),
                totalCost,
                results.map((r) => ({ wallet: r.agentWallet, serviceType: r.serviceType, metrics: r.metrics! }))
            );

            await TransactionLogger.logWorkflow(
                { orchestratorWallet: payer, totalSteps: results.length, totalCost, totalDuration: workflowDuration, status: 'completed' },
                results.map((r) => ({ stepNumber: r.step, serviceType: r.serviceType, agentWallet: r.agentWallet, cost: r.cost, duration: r.duration }))
            );

            return {
                success: true,
                steps: results,
                totalCost,
                totalDuration: workflowDuration,
                charged: !anyDemo,
                channel: channelState,
                settlement: { autoSettled: false, channelId, status: 'open' },
                revenueDistribution: {
                    participants: distribution.participants.map((p) => ({ wallet: p.agentWallet, share: p.normalizedWeight, payment: p.finalPayment })),
                },
            };
        } catch (error: unknown) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            console.error(`[Orchestrator] Workflow failed (not charged): ${errorMessage}`);
            return { success: false, steps: results, totalCost: 0, totalDuration: Date.now() - startTime, charged: false, error: errorMessage };
        } finally {
            ChannelService.unlock(channelId);
        }
    }

    /**
     * Get pricing comparison for a service across all available agents
     */
    static async getPricingComparison(serviceType: string) {
        const agents = await AgentService.getByServiceType(serviceType);

        return agents.map(agent => {
            const pricing = agent.pricing.find(p => p.serviceType === serviceType);
            return {
                wallet: agent.wallet,
                price: pricing?.priceUsdc || 0,
                reputation: agent.reputation,
                active: agent.active,
            };
        }).sort((a, b) => a.price - b.price);
    }
}
