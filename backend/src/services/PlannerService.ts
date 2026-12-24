import { config } from '../config';
import { DataKind, SERVICE_CAPABILITIES, ServiceCapability, TargetLanguage } from '../config/agentCatalog';
import { AgentService } from './AgentService';
import { PlannerUnavailableError } from './PlanLimit';

/**
 * Turns a goal into a plan. Gemini (via the agent server's /plan) only proposes: its reply is
 * untrusted text that must match a strict schema and pass every check below. The plan names
 * services, never agents or prices; those come from the registry (OrchestratorService).
 */

export const MAX_PLAN_STEPS = 5;
export const MAX_GOAL_LENGTH = 4000;

export type StepInput = { from: 'user'; value: string } | { from: string };

export interface PlannedServiceStep {
    id: string;               // s1..s5
    service: string;
    input: StepInput;         // text/URL copied from the goal, or an earlier step's output
    targetLanguage?: TargetLanguage;
}

export type PlanResult =
    | { feasible: true; steps: PlannedServiceStep[] }
    | { feasible: false; reason: string };

export type ServiceMap = Record<string, ServiceCapability>;
/** Sends the goal and the service list to the model and returns its raw reply. */
export type ModelCaller = (goal: string, services: ServiceMap) => Promise<string>;

/** The model's reply is not a valid plan. Nothing is run or charged. */
export class InvalidPlanError extends Error {}

const STEP_ID = /^s[1-9]$/;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unknown fields are refused, so a "price" or "agentWallet" in the reply can never be used. */
function onlyKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
    const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
    if (extra.length > 0) throw new InvalidPlanError(`Unexpected field "${extra[0].slice(0, 40)}" in ${where}`);
}

function cleanReason(value: unknown): string {
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    return text || 'The available agents cannot do this.';
}

/** Parse the reply against the schema. Checks shape and types only. */
export function parseModelPlan(raw: string): PlanResult {
    if (typeof raw !== 'string' || !raw.trim()) throw new InvalidPlanError('The model returned an empty reply');
    const unfenced = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let data: unknown;
    try {
        data = JSON.parse(unfenced);
    } catch {
        throw new InvalidPlanError('The model did not return valid JSON');
    }
    if (!isObject(data)) throw new InvalidPlanError('The plan must be a JSON object');
    onlyKeys(data, ['feasible', 'reason', 'steps'], 'the plan');
    if (typeof data.feasible !== 'boolean') throw new InvalidPlanError('"feasible" must be true or false');
    if (!data.feasible) return { feasible: false, reason: cleanReason(data.reason) };
    if (!Array.isArray(data.steps)) throw new InvalidPlanError('"steps" must be a list');

    const steps = data.steps.map((step, i): PlannedServiceStep => {
        const where = `step ${i + 1}`;
        if (!isObject(step)) throw new InvalidPlanError(`${where} must be an object`);
        onlyKeys(step, ['id', 'service', 'input', 'targetLanguage'], where);
        if (typeof step.id !== 'string' || !STEP_ID.test(step.id)) throw new InvalidPlanError(`${where} has an invalid id`);
        if (typeof step.service !== 'string') throw new InvalidPlanError(`${where} has no service`);
        if (!isObject(step.input) || typeof step.input.from !== 'string') throw new InvalidPlanError(`${where} has an invalid input`);
        onlyKeys(step.input, step.input.from === 'user' ? ['from', 'value'] : ['from'], `the input of ${where}`);
        let input: StepInput;
        if (step.input.from === 'user') {
            if (typeof step.input.value !== 'string') throw new InvalidPlanError(`${where} has no input value`);
            input = { from: 'user', value: step.input.value };
        } else {
            input = { from: step.input.from };
        }
        const out: PlannedServiceStep = { id: step.id, service: step.service, input };
        if (step.targetLanguage !== undefined) out.targetLanguage = step.targetLanguage as TargetLanguage; // checked below
        return out;
    });
    return { feasible: true, steps };
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

function kindOf(value: string): DataKind {
    return /^https?:\/\/\S+$/i.test(value.trim()) ? 'url' : 'text';
}

/**
 * Check a parsed plan in code: 1-5 steps, unique ids, registered services, compatible inputs and
 * outputs, and only references to earlier steps (so the order is valid and there are no cycles).
 * Text given to a step must come from the goal, so the model can't invent a URL or content.
 */
export function validatePlan(plan: PlanResult, goal: string, services: ServiceMap): PlanResult {
    if (!plan.feasible) return plan;
    const { steps } = plan;
    if (steps.length === 0) throw new InvalidPlanError('The plan has no steps');
    if (steps.length > MAX_PLAN_STEPS) throw new InvalidPlanError(`The plan has ${steps.length} steps; the maximum is ${MAX_PLAN_STEPS}`);

    const goalText = normalize(goal);
    const seen = new Map<string, PlannedServiceStep>();
    for (const step of steps) {
        if (seen.has(step.id)) throw new InvalidPlanError(`Duplicate step id ${step.id}`);
        const capability = Object.prototype.hasOwnProperty.call(services, step.service) ? services[step.service] : undefined;
        if (!capability) throw new InvalidPlanError(`Unknown or unavailable service "${step.service.slice(0, 40)}"`);

        let kind: DataKind;
        if (step.input.from === 'user') {
            const value = normalize((step.input as { value: string }).value);
            if (!value) throw new InvalidPlanError(`Step ${step.id} has an empty input`);
            if (!goalText.includes(value)) throw new InvalidPlanError(`The input of step ${step.id} is not part of your goal`);
            kind = kindOf(value);
        } else {
            const source = seen.get(step.input.from);
            if (!source) throw new InvalidPlanError(`Step ${step.id} uses "${step.input.from.slice(0, 20)}", which is not an earlier step`);
            kind = services[source.service].produces;
        }
        if (!capability.accepts.includes(kind)) {
            throw new InvalidPlanError(`${step.service} needs ${capability.accepts.join(' or ')} input, but step ${step.id} gives it ${kind}`);
        }

        const languages = capability.params?.targetLanguage;
        if (languages && !languages.includes(step.targetLanguage as string)) {
            throw new InvalidPlanError(`Step ${step.id} needs a target language: ${languages.join(' or ')}`);
        }
        if (!languages && step.targetLanguage !== undefined) throw new InvalidPlanError(`${step.service} takes no target language`);
        seen.set(step.id, step);
    }
    return plan;
}

/** Services with at least one active registered agent that can be planned from typed text. */
export async function availableServices(): Promise<ServiceMap> {
    const agents = await AgentService.getAll();
    const map: ServiceMap = {};
    for (const [type, capability] of Object.entries(SERVICE_CAPABILITIES)) {
        if (capability.plannable && agents.some((a) => a.services.some((s) => s.type === type))) map[type] = capability;
    }
    return map;
}

export const askAgentServer: ModelCaller = async (goal, services) => {
    let response: globalThis.Response;
    try {
        response = await fetch(`${config.agentServerUrl}/plan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                goal,
                services: Object.entries(services).map(([type, c]) => ({
                    type, description: c.description, accepts: c.accepts, produces: c.produces, params: c.params,
                })),
            }),
            signal: AbortSignal.timeout(45_000),
        });
    } catch (error) {
        // After a timeout the model may still have worked on it, so that attempt counts
        if (error instanceof Error && error.name === 'TimeoutError') throw new Error('Planning took too long; try again shortly');
        throw new PlannerUnavailableError('The planner is unreachable; try again shortly');
    }
    const body = (await response.json().catch(() => ({}))) as { success?: boolean; text?: string; error?: string; error_type?: string };
    if (!response.ok || !body.success || typeof body.text !== 'string') {
        const message = body.error || `The planner returned ${response.status}`;
        throw body.error_type === 'llm_unavailable' ? new PlannerUnavailableError(message) : new Error(message);
    }
    return body.text;
};

export function checkGoal(goal: unknown, maxLength = MAX_GOAL_LENGTH): string {
    if (typeof goal !== 'string' || !goal.trim()) throw new Error('Type a goal first');
    if (goal.trim().length > maxLength) throw new Error(`The goal is too long (max ${maxLength} characters)`);
    return goal.trim();
}

export async function planGoal(
    goal: string,
    callModel: ModelCaller = askAgentServer,
    services?: ServiceMap
): Promise<PlanResult> {
    const map = services ?? (await availableServices());
    if (Object.keys(map).length === 0) return { feasible: false, reason: 'No agents are registered right now.' };
    return validatePlan(parseModelPlan(await callModel(goal, map)), goal, map);
}
