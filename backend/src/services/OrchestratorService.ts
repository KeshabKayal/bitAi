import { AgentService } from './AgentService';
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

export class OrchestratorService {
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
                const candidates = await AgentService.getByServiceType(step.serviceType);
                if (candidates.length === 0) throw new Error(`No agents available for ${step.serviceType}`);
                agent = candidates.sort((a, b) => {
                    const priceA = a.pricing.find((p) => p.serviceType === step.serviceType)?.priceUsdc ?? Infinity;
                    const priceB = b.pricing.find((p) => p.serviceType === step.serviceType)?.priceUsdc ?? Infinity;
                    if (priceA !== priceB) return priceA - priceB;
                    return b.reputation - a.reputation || a.wallet.localeCompare(b.wallet);
                })[0];
            }
            const priceUsd = Number(agent.pricing.find((p) => p.serviceType === step.serviceType)?.priceUsdc);
            let priceWei: bigint;
            try {
                priceWei = PaymentService.priceToWei(priceUsd);
            } catch (error) {
                throw new Error(`Agent ${agent.wallet} has no valid price for ${step.serviceType}: ${error instanceof Error ? error.message : error}`);
            }
            steps.push({ serviceType: step.serviceType, agent, priceUsd, priceWei });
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
     * Run a paid workflow. The voucher is verified BEFORE any agent runs and committed only if
     * every step succeeds with a real (non-demo) result; otherwise the run is free and the
     * voucher is discarded, so the keeper can never submit it.
     */
    static async executeWorkflow(
        payer: string,
        workflowSteps: WorkflowStep[],
        channelId: string | undefined,
        voucher: VoucherInput | undefined
    ): Promise<WorkflowResult> {
        const results: StepResult[] = [];
        let totalCost = 0;
        const startTime = Date.now();

        if (!channelId) {
            return { success: false, steps: [], totalCost: 0, totalDuration: 0, error: 'A funded payment channel is required. Open one in the Wallet tab.' };
        }
        if (!voucher?.signature || !voucher.cumulativeAmount) {
            return { success: false, steps: [], totalCost: 0, totalDuration: 0, error: 'A signed payment voucher is required for this run' };
        }
        if (!ChannelService.tryLock(channelId)) {
            return { success: false, steps: [], totalCost: 0, totalDuration: 0, error: 'Another paid run is in progress on this channel; try again when it finishes' };
        }

        console.log(`\n[Orchestrator] Workflow with ${workflowSteps.length} steps, payer ${payer.slice(0, 10)}...`);

        try {
            // 1. Plan and verify payment before doing any work
            const plan = await this.planWorkflow(workflowSteps);
            const verified = await ChannelService.verifyVoucher(channelId, payer, plan.totalWei, voucher.cumulativeAmount, voucher.signature);
            console.log(`[Orchestrator] Voucher verified: cumulative ${voucher.cumulativeAmount} wei`);

            // 2. Run the steps, chaining outputs
            let previousOutput: unknown = null;
            for (let i = 0; i < plan.steps.length; i++) {
                const planned = plan.steps[i];
                const stepStart = Date.now();
                const stepInput = i === 0 ? workflowSteps[i].input : previousOutput;

                const execution = await AgentService.execute(planned.agent.wallet, planned.serviceType, stepInput);
                await AgentService.updateReputation(planned.agent.wallet, 10);

                const duration = Date.now() - stepStart;
                const outputSizeBytes = new TextEncoder().encode(JSON.stringify(execution.output)).length;
                totalCost += execution.cost;
                results.push({
                    step: i + 1,
                    serviceType: planned.serviceType,
                    agentWallet: planned.agent.wallet,
                    input: stepInput,
                    output: execution.output,
                    cost: execution.cost,
                    duration,
                    outputSizeBytes,
                    metrics: RevenueShareService.createMetrics(planned.serviceType, duration, outputSizeBytes, 1.0),
                    demo: execution.demo,
                    demoReason: execution.demoReason,
                });
                previousOutput = execution.output;
            }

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
                    plan.steps.map((s) => ({ agentWallet: s.agent.wallet, amount: s.priceWei, serviceType: s.serviceType }))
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
            return { success: false, steps: results, totalCost: 0, totalDuration: Date.now() - startTime, error: errorMessage };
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
