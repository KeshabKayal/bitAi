import { AgentService } from './AgentService';
import { PaymentService, RevenueShareService } from './PaymentService';
import { TransactionLogger } from './TransactionLogger';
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
}

export class OrchestratorService {
    /**
     * Execute a multi-step workflow with automatic agent selection and payment routing
     * @param orchestratorWallet - Wallet of the orchestrator (pays for all steps)
     * @param workflowSteps - Array of steps to execute
     * @param channelId - Optional: Pre-opened payment channel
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
        const channelsCreated = new Set<string>();

        console.log(`\n[Orchestrator] Starting workflow with ${workflowSteps.length} steps...`);
        console.log(`[Orchestrator] Payer: ${orchestratorWallet.slice(0, 10)}...`);

        try {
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

                // 2. Prepare input (use previous output if this is a chained step)
                const stepInput = i === 0 ? step.input : previousOutput;

                // 3. Execute service
                const execution = await AgentService.execute(
                    selectedAgent.wallet,
                    step.serviceType,
                    stepInput
                );

                // 4. Process payment via Yellow Network
                let paymentTxId: string | undefined;
                if (execution.cost > 0) {
                    try {
                        // Use provided channel or create one
                        let activeChannelId = channelId;
                        const { YellowService } = await import('./YellowService');

                        if (!activeChannelId || activeChannelId === 'default-channel') {
                            // Create a real Yellow session/channel
                            const payerWallet = userWallet || orchestratorWallet;
                            // Use 1e18 units (1 ETH) as initial balance - payments use 1e15 per dollar
                            const initialBalance = '1000000000000000000'; // 1e18 wei equivalent
                            const session = await YellowService.createSession(
                                payerWallet,
                                selectedAgent.wallet,
                                initialBalance,
                                '0'
                            );
                            activeChannelId = session.channelId;
                            channelsCreated.add(activeChannelId);
                            console.log(`[Orchestrator] Created Yellow channel: ${activeChannelId.slice(0, 10)}...`);
                        } else {
                            // Using existing channel - log it
                            console.log(`[Orchestrator] Using existing channel: ${activeChannelId.slice(0, 10)}...`);
                            channelsCreated.add(activeChannelId);
                        }

                        // Get channel to find the correct "to" address (channel partner)
                        const channel = await YellowService.getChannel(activeChannelId);
                        const payerWallet = userWallet || orchestratorWallet;
                        // Pay to channel's agentB (the pool), not the specific agent
                        // This consolidates all agent fees into the visible "Agent Pool"
                        const toAddress = channel ? channel.agentB : selectedAgent.wallet;

                        const payment = await PaymentService.transfer(
                            activeChannelId,
                            payerWallet,
                            toAddress,
                            execution.cost,
                            selectedAgent.wallet // Log actual recipient for tracking
                        );
                        paymentTxId = payment.transaction.id;
                        console.log(`[Orchestrator] Yellow payment: $${execution.cost} -> ${selectedAgent.wallet.slice(0, 10)}... (gas: $0)`);
                    } catch (paymentError) {
                        // Fallback: log payment without actual Yellow channel (for testing/demo)
                        // Still create a "mock" channel ID so the UI shows the batched payments
                        const mockChannelId = `mock-channel-${Date.now()}`;
                        if (channelsCreated.size === 0) {
                            channelsCreated.add(mockChannelId);
                        }

                        console.log(`[Orchestrator] Payment logged (mock): $${execution.cost} -> ${selectedAgent.wallet.slice(0, 10)}...`);
                        paymentTxId = `tx-${Date.now()}`;

                        // Still log the transaction for analytics
                        await TransactionLogger.logTransaction({
                            fromWallet: orchestratorWallet,
                            toWallet: selectedAgent.wallet,
                            amount: execution.cost,
                            channelId: mockChannelId,
                            gasCost: 0,
                            status: 'completed'
                        });
                    }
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

            // Keep channels OPEN for user to manually settle later
            // This allows batching multiple payments before a single settlement tx (gas savings!)
            let settlement: WorkflowResult['settlement'] = undefined;
            const allChannelIds = [...channelsCreated];
            // Also include the provided channelId if it was used
            if (channelId && channelId !== 'default-channel') {
                allChannelIds.push(channelId);
            }

            if (allChannelIds.length > 0) {
                const primaryChannelId = allChannelIds[0];
                // Return channel info for manual settlement by user
                settlement = {
                    autoSettled: false,
                    channelId: primaryChannelId,
                    status: 'open',
                    error: undefined,
                };
                console.log(`[Orchestrator] Channel remains open for manual settlement: ${primaryChannelId.slice(0, 16)}...`);
                console.log(`[Orchestrator] User can settle via UI when ready (batches all payments into 1 tx)`);
            }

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
