import { AgentService, ExecutionResult } from './AgentService';
import { PlannedServiceStep } from './PlannerService';
import type { StepResult } from './OrchestratorService';

/** An approved step: the service from the plan, the agent and price from the registry. */
export interface ApprovedStep extends PlannedServiceStep {
    agentWallet: string;
    priceUsd: number;
    priceWei: string;
}

export type ExecuteFn = (wallet: string, serviceType: string, input: unknown) => Promise<ExecutionResult>;

/** Agent input for a step. Outputs of earlier steps are only ever passed on as data. */
export function buildInput(step: PlannedServiceStep, outputs: Map<string, unknown>): unknown {
    const source = step.input.from === 'user' ? (step.input as { value: string }).value : outputs.get(step.input.from);
    if (step.targetLanguage) return { data: source, target_language: step.targetLanguage };
    if (step.service === 'scraper') return { url: source };
    return typeof source === 'string' ? { text: source } : source;
}

export interface ExecutorOptions {
    execute?: ExecuteFn;
    makeResult: (step: number, serviceType: string, wallet: string, input: unknown, execution: ExecutionResult, duration: number) => StepResult;
}

/** Run the approved steps in order, each on its approved agent. */
export async function executePlan(steps: ApprovedStep[], results: StepResult[], opts: ExecutorOptions): Promise<void> {
    const execute = opts.execute ?? AgentService.execute.bind(AgentService);
    const outputs = new Map<string, unknown>();
    for (const [i, step] of steps.entries()) {
        const started = Date.now();
        const input = buildInput(step, outputs);
        const execution = await execute(step.agentWallet, step.service, input);
        await AgentService.updateReputation(step.agentWallet, 10);
        outputs.set(step.id, execution.output);
        results.push(opts.makeResult(i + 1, step.service, step.agentWallet, input, execution, Date.now() - started));
    }
}
