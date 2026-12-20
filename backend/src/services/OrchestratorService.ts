import { AgentService } from './AgentService';
import { PaymentService, RevenueShareService } from './PaymentService';
import { TransactionLogger } from './TransactionLogger';
import { ChannelService } from './ChannelService';
import { ContributionMetrics } from '../types';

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
    paymentTxId?: string;
    metrics?: ContributionMetrics;
    demo?: boolean;       // DEMO_MODE fallback (Gemini unavailable); not charged
    demoReason?: string;
}

export class OrchestratorService {
    /**
     * Execute a multi-step workflow with automatic agent selection and payment routing
     * @param orchestratorWallet - Wallet of the orchestrator (pays for all steps)
     * @param workflowSteps - Array of steps to execute
     * @param channelId - The payer's open, funded payment channel (required)
     */
    static async executeWorkflow(
        orchestratorWallet: string,
        workflowSteps: WorkflowStep[],
        channelId?: string,
        userWallet?: string
    ): Promise<WorkflowResult> {
        const results: StepResult[] = [];
        let totalCost = 0;
        let totalDuration = 0;
        const startTime = Date.now();
        const payer = userWallet || orchestratorWallet;

        console.log(`\n[Orchestrator] Starting workflow with ${workflowSteps.length} steps...`);
        console.log(`[Orchestrator] Payer: ${payer.slice(0, 10)}...`);

        try {
            // Every run is paid from the payer's own funded channel. No channel, no execution.
            if (!channelId) {
                throw new Error('A funded payment channel is required. Open one in the Wallet tab.');
            }
            const channel = await ChannelService.getChannel(channelId);
            if (!channel || channel.status !== 'open') {
                throw new Error('Payment channel not found or already closed');
            }
            if (channel.agentA.toLowerCase() !== payer.toLowerCase()) {
                throw new Error('This payment channel does not belong to your wallet');
            }

            let previousOutput: unknown = null;

            for (let i = 0; i < workflowSteps.length; i++) {
                const step = workflowSteps[i];
                const stepStartTime = Date.now();

                console.log(`\n[Orchestrator] Step ${i + 1}/${workflowSteps.length}: ${step.serviceType}`);

                // 1. Select agent (specified or cheapest available)
                let selectedAgent;
                if (step.agentWallet) {
                    selectedAgent = await AgentService.getByWallet(step.agentWallet);
                    if (!selectedAgent) {
                        throw new Error(`Agent ${step.agentWallet} not found`);
                    }
                } else {
                    // Auto-select cheapest agent for this service type
                    const candidates = await AgentService.getByServiceType(step.serviceType);
                    if (candidates.length === 0) {
                        throw new Error(`No agents available for ${step.serviceType}`);
                    }

                    // Sort by price (ascending) and reputation (descending)
                    selectedAgent = candidates.sort((a, b) => {
                        const priceA = a.pricing.find(p => p.serviceType === step.serviceType)?.priceUsdc || Infinity;
                        const priceB = b.pricing.find(p => p.serviceType === step.serviceType)?.priceUsdc || Infinity;
                        if (priceA !== priceB) return priceA - priceB;
                        return b.reputation - a.reputation; // Tie-break by reputation
                    })[0];
                }

                console.log(`[Orchestrator] Selected agent: ${selectedAgent.wallet.slice(0, 10)}...`);

                // Check the channel can cover this step BEFORE running the agent
                const price = selectedAgent.pricing.find(p => p.serviceType === step.serviceType)?.priceUsdc || 0;
                if (channel.balanceA < PaymentService.toUnits(price)) {
                    throw new Error(`Insufficient channel balance for ${step.serviceType} ($${price}). Open a new channel.`);
                }

                // 2. Prepare input (use previous output if this is a chained step)
                const stepInput = i === 0 ? step.input : previousOutput;

                // 3. Execute service
                const execution = await AgentService.execute(
                    selectedAgent.wallet,
                    step.serviceType,
                    stepInput
                );

                // 4. Pay through the channel. Demo responses are free.
                let paymentTxId: string | undefined;
                if (execution.cost > 0 && !execution.demo) {
                    const payment = await PaymentService.transfer(
                        channelId,
                        payer,
                        channel.agentB,
                        execution.cost,
                        selectedAgent.wallet // Log the agent that did the work
                    );
                    paymentTxId = payment.transaction.id;
                    console.log(`[Orchestrator] Channel payment: $${execution.cost} for ${step.serviceType} (off-chain, no gas)`);
                }

                // 5. Update reputation (success)
                await AgentService.updateReputation(selectedAgent.wallet, 10);

                const stepDuration = Date.now() - stepStartTime;
                totalCost += execution.cost;
                totalDuration += stepDuration;

                // Calculate output size for metrics
                const outputStr = JSON.stringify(execution.output);
                const outputSizeBytes = new TextEncoder().encode(outputStr).length;

                // Create contribution metrics
                const metrics = RevenueShareService.createMetrics(
                    step.serviceType,
                    stepDuration,
                    outputSizeBytes,
                    1.0 // Default quality score
                );

                // 6. Store result with metrics
                results.push({
                    step: i + 1,
                    serviceType: step.serviceType,
                    agentWallet: selectedAgent.wallet,
                    input: stepInput,
                    output: execution.output,
                    cost: execution.cost,
                    duration: stepDuration,
                    outputSizeBytes,
                    paymentTxId,
                    metrics,
                    demo: execution.demo,
                    demoReason: execution.demoReason,
                });

                previousOutput = execution.output;
            }

            const workflowDuration = Date.now() - startTime;
            console.log(`\n[Orchestrator] Workflow completed in ${workflowDuration}ms`);
            console.log(`[Orchestrator] Total cost: $${totalCost} | Steps: ${results.length}`);

            // Calculate revenue distribution using dynamic weights
            const participants = results.map(r => ({
                wallet: r.agentWallet,
                serviceType: r.serviceType,
                metrics: r.metrics!,
            }));
            const distribution = RevenueShareService.distributePayments(
                'workflow-' + Date.now(),
                totalCost,
                participants
            );

            console.log(`[Orchestrator] Revenue distribution:`);
            distribution.participants.forEach(p => {
                console.log(`  - ${p.agentWallet.slice(0, 10)}... (${p.serviceType}): $${p.finalPayment.toFixed(4)} (${(p.normalizedWeight * 100).toFixed(1)}%)`);
            });

            // Log workflow to database
            await TransactionLogger.logWorkflow(
                {
                    orchestratorWallet,
                    totalSteps: workflowSteps.length,
                    totalCost,
                    totalDuration: workflowDuration,
                    status: 'completed'
                },
                results.map(r => ({
                    stepNumber: r.step,
                    serviceType: r.serviceType,
                    agentWallet: r.agentWallet,
                    cost: r.cost,
                    duration: r.duration,
                    paymentTxId: r.paymentTxId
                }))
            );

            // The channel stays open so more tasks can be batched before one close
            const settlement: WorkflowResult['settlement'] = {
                autoSettled: false,
                channelId,
                status: 'open',
            };

            return {
                success: true,
                steps: results,
                totalCost,
                totalDuration: workflowDuration,
                settlement,
                revenueDistribution: {
                    participants: distribution.participants.map(p => ({
                        wallet: p.agentWallet,
                        share: p.normalizedWeight,
                        payment: p.finalPayment,
                    })),
                },
            };

        } catch (error: unknown) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            console.error(`[Orchestrator] ✗ Workflow failed: ${errorMessage}`);

            return {
                success: false,
                steps: results,
                totalCost,
                totalDuration: Date.now() - startTime,
                error: errorMessage,
            };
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
