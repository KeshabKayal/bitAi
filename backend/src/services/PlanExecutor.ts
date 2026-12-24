import { config } from '../config';
import { AgentService, ExecuteOptions, ExecutionResult, TemporaryAgentError } from './AgentService';
import { OrchestratorService, StepResult } from './OrchestratorService';
import { PlannedServiceStep } from './PlannerService';

/** An approved step: the service from the plan; the agents and price from the registry. */
export interface ApprovedStep extends PlannedServiceStep {
    agentWallet: string;
    fallbacks: string[];  // other agents for this service at the same price or less, best first
    priceUsd: number;
    priceWei: string;
}

export type ExecuteFn = (wallet: string, serviceType: string, input: unknown, options: ExecuteOptions) => Promise<ExecutionResult>;

/** Progress of one step, sent as it happens. */
export interface StepEvent {
    type: 'step';
    id: string;
    step: number;                 // 1-based position in the plan
    state: 'running' | 'retrying' | 'fallback' | 'done' | 'failed' | 'stopped';
    elapsedMs: number;            // since this step started
    agentWallet?: string;         // the agent now working on the step
    message?: string;             // why it is being retried or has failed
    result?: StepResult;          // with state 'done': the output, duration and demo flag
}

export interface ExecutorOptions {
    execute?: ExecuteFn;
    onEvent?: (event: StepEvent) => void;
    allowDemo?: boolean;    // false: a model outage fails the step instead of showing a demo response
    signal?: AbortSignal;   // the caller went away: stop the run (nothing is charged)
    timeoutMs?: number;     // per attempt
    retryDelayMs?: number;
}

/** Agent input for a step. An earlier step's output is only ever passed on as plain text. */
export function buildInput(step: PlannedServiceStep, outputs: Map<string, unknown>): unknown {
    const source = step.input.from === 'user' ? (step.input as { value: string }).value : asText(outputs.get(step.input.from));
    if (step.service === 'scraper') return { url: source };
    return step.targetLanguage ? { data: source, target_language: step.targetLanguage } : { text: source };
}

/** One attempt, stopped after timeoutMs or when the run is stopped, whether or not the agent listens. */
async function attempt(execute: ExecuteFn, wallet: string, step: ApprovedStep, input: unknown, timeoutMs: number, stop: AbortSignal) {
    const controller = new AbortController();
    let giveUp: (why: string) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
        giveUp = (why) => {
            controller.abort();
            reject(new TemporaryAgentError(why));
        };
    });
    const onStop = () => giveUp('Stopped');
    stop.addEventListener('abort', onStop, { once: true });
    const timer = setTimeout(() => giveUp(`Timed out after ${timeoutMs / 1000}s`), timeoutMs);
    try {
        return await Promise.race([execute(wallet, step.service, input, { signal: controller.signal, allowDemo: false }), stopped]);
    } finally {
        clearTimeout(timer);
        stop.removeEventListener('abort', onStop);
    }
}

/**
 * Try the approved agent, once more after a temporary error, then each fallback agent once.
 * Other errors (a bad URL, say) fail the step at once. If only the model was down and DEMO_MODE
 * offers a labelled demo response, use it; the payment flow then makes the whole run free.
 */
type Settings = Required<Pick<ExecutorOptions, 'execute' | 'timeoutMs' | 'retryDelayMs' | 'allowDemo'>>;
type Report = (state: StepEvent['state'], extra?: Partial<StepEvent>) => void;

async function runStep(step: ApprovedStep, input: unknown, options: Settings, stop: AbortSignal, report: Report) {
    let attempts = 0;
    let demo: ExecutionResult | undefined;
    let lastError: Error = new Error('No agent available');
    for (const wallet of [step.agentWallet, step.agentWallet, ...step.fallbacks]) {
        if (attempts > 0) report(attempts === 1 ? 'retrying' : 'fallback', { agentWallet: wallet, message: lastError.message });
        if (attempts === 1) await new Promise((r) => setTimeout(r, options.retryDelayMs));
        if (stop.aborted) throw new Error('Stopped');
        attempts++;
        try {
            const execution = await attempt(options.execute, wallet, step, input, options.timeoutMs, stop);
            return { execution, wallet, attempts };
        } catch (error) {
            if (stop.aborted || !(error instanceof TemporaryAgentError)) throw error;
            demo = demo ?? error.demo;
            lastError = error;
            console.warn(`[Executor] ${step.service} attempt ${attempts} on ${wallet.slice(0, 10)}... failed: ${error.message}`);
        }
    }
    if (demo && options.allowDemo) return { execution: demo, wallet: step.agentWallet, attempts };
    throw lastError;
}

/**
 * Run the approved steps. Each starts as soon as the step it reads from is done, so independent
 * steps run in parallel. The first failure stops the others and fails the run. Results are
 * appended in plan order. Agents, prices and wiring are fixed here; nothing in an agent's
 * output or a web page is read as an instruction.
 */
export async function executePlan(steps: ApprovedStep[], results: StepResult[], opts: ExecutorOptions = {}): Promise<void> {
    const options: Settings = {
        execute: opts.execute ?? AgentService.execute.bind(AgentService),
        timeoutMs: opts.timeoutMs ?? config.stepTimeoutMs,
        retryDelayMs: opts.retryDelayMs ?? 500,
        allowDemo: opts.allowDemo ?? true,
    };
    const controller = new AbortController();
    const outputs = new Map<string, unknown>();
    const running = new Map<string, Promise<void>>();
    let failure: Error | undefined;
    const disconnected = () => {
        failure = failure ?? new Error('The connection was closed, so the run was stopped');
        controller.abort();
    };
    if (opts.signal?.aborted) disconnected();
    opts.signal?.addEventListener('abort', disconnected, { once: true });

    const run = async (step: ApprovedStep, index: number) => {
        const started = Date.now();
        const report: Report = (state, extra = {}) => opts.onEvent?.({
            type: 'step', id: step.id, step: index + 1, state, elapsedMs: Date.now() - started, ...extra,
        });
        report('running', { agentWallet: step.agentWallet });
        try {
            const input = buildInput(step, outputs);
            const { execution, wallet, attempts } = await runStep(step, input, options, controller.signal, report);
            // The user pays the approved price even when a cheaper fallback did the work
            const charged = execution.demo ? execution : { ...execution, cost: step.priceUsd };
            const result = OrchestratorService.stepResult(index + 1, step.service, wallet, input, charged, Date.now() - started);
            result.attempts = attempts;
            if (wallet !== step.agentWallet) result.fallbackFrom = step.agentWallet;
            outputs.set(step.id, execution.output);
            results.push(result);
            report('done', { agentWallet: wallet, result });
            if (!execution.demo) await AgentService.updateReputation(wallet, 10);
        } catch (error) {
            if (!failure) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                failure = new Error(`Step ${index + 1} (${step.service}) failed: ${message}`);
                controller.abort();
                report('failed', { message });
            } else {
                report('stopped');
            }
            throw failure;
        }
    };

    steps.forEach((step, index) => {
        const ready = step.input.from === 'user' ? Promise.resolve() : running.get(step.input.from)!;
        running.set(step.id, ready.then(() => {
            if (failure) throw failure;
            return run(step, index);
        }));
    });
    await Promise.allSettled(running.values());
    opts.signal?.removeEventListener('abort', disconnected);
    results.sort((a, b) => a.step - b.step);
    if (failure) throw failure;
}

function asText(output: unknown): string {
    if (typeof output === 'string') return output;
    const page = output as { title?: unknown; content?: unknown } | null;
    if (page && typeof page.content === 'string') {
        return typeof page.title === 'string' ? `${page.title}\n\n${page.content}` : page.content;
    }
    return JSON.stringify(output, null, 2) ?? '';
}

const LABELS: Record<string, string> = { scraper: 'Page text', summarizer: 'Summary', translation: 'Translation' };

/** The outputs no later step used, as one text; titled sections when there are several. */
export function combineOutputs(steps: ApprovedStep[], results: StepResult[]): string {
    const used = new Set(steps.map((s) => s.input.from));
    const final = steps.map((step, i) => ({ step, result: results[i] })).filter(({ step }) => !used.has(step.id));
    if (final.length === 1) return asText(final[0].result.output);
    return final.map(({ step, result }) => {
        const label = LABELS[step.service] ?? step.service;
        return `${label}${step.targetLanguage ? ` (${step.targetLanguage})` : ''}\n${asText(result.output)}`;
    }).join('\n\n');
}
