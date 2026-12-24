import { Agent, ServiceDef, PricingDef } from '../types';
import { ethers } from 'ethers';
import { generateId } from '../utils/blockchain';
import { getSQL } from './DatabaseService';
import { DemoService } from './DemoService';
import { AGENT_CATALOG, payoutAddressFor } from '../config/agentCatalog';
import { config } from '../config';

// In-memory cache (used when database not available or for fast lookups)
const agentsCache: Map<string, Agent> = new Map();
// Track if we've loaded from DB
let cacheInitialized = false;

// Service execution result
export interface ExecutionResult {
    success: boolean;
    output: unknown;
    cost: number;
    duration: number;
    demo?: boolean;       // true when DEMO_MODE served a fallback because Gemini was unavailable
    demoReason?: string;
}

/**
 * A failure worth retrying: agent server unreachable or slow, a 429/5xx, or the model being
 * unavailable. Everything else (bad URL, empty text...) would fail the same way again.
 */
export class TemporaryAgentError extends Error {
    constructor(message: string, readonly demo?: ExecutionResult) {
        super(message);
    }
}

export interface ExecuteOptions {
    signal?: AbortSignal;
    /** false: report a Gemini outage as a TemporaryAgentError (carrying the demo response, if any) */
    allowDemo?: boolean;
}

function agentErrorMessage(output: unknown): string {
    if (typeof output === 'string' && output) return output;
    if (output && typeof output === 'object' && typeof (output as { error?: unknown }).error === 'string') {
        return (output as { error: string }).error;
    }
    return 'Agent could not complete the task';
}

export class AgentService {
    // Initialize cache from database on first call
    private static async ensureCacheInitialized(): Promise<void> {
        if (cacheInitialized) return;

        const sql = getSQL();
        if (sql) {
            try {
                const rows = await sql`
                    SELECT id, wallet, services, pricing, reputation, active, created_at
                    FROM agents
                    WHERE active = true
                `;

                for (const row of rows) {
                    const agent: Agent = {
                        id: row.id,
                        wallet: row.wallet,
                        services: row.services as ServiceDef[],
                        pricing: row.pricing as PricingDef[],
                        reputation: row.reputation,
                        active: row.active,
                        createdAt: row.created_at,
                    };
                    agentsCache.set(agent.wallet, agent);
                }

                console.log(`[Agent] Loaded ${rows.length} agents from database`);
            } catch (error) {
                console.error('[Agent] Failed to load agents from database:', error);
            }
        }

        cacheInitialized = true;
    }

    // Register a new agent. The agent operator supplies its own payout address;
    // the backend never generates or stores agent private keys.
    static async register(
        services: ServiceDef[],
        pricing: PricingDef[],
        payoutWallet: string
    ): Promise<Agent> {
        await this.ensureCacheInitialized();

        if (!ethers.isAddress(payoutWallet)) {
            throw new Error('A valid payout wallet address is required');
        }
        const address = ethers.getAddress(payoutWallet);
        if (agentsCache.has(address)) {
            throw new Error('An agent with this wallet is already registered');
        }

        const agent: Agent = {
            id: generateId(),
            wallet: address,
            services,
            pricing,
            reputation: 500,
            active: true,
            createdAt: new Date(),
        };

        // Save to database if available
        const sql = getSQL();
        if (sql) {
            try {
                await sql`
                    INSERT INTO agents (id, wallet, services, pricing, reputation, active, created_at)
                    VALUES (${agent.id}, ${agent.wallet}, ${JSON.stringify(services)}, ${JSON.stringify(pricing)}, ${agent.reputation}, ${agent.active}, ${agent.createdAt})
                    ON CONFLICT (wallet) DO UPDATE
                    SET services = EXCLUDED.services, pricing = EXCLUDED.pricing, active = true, updated_at = NOW()
                `;
                console.log(`[Agent] Saved to database: ${agent.wallet.slice(0, 10)}...`);
            } catch (error) {
                console.error('[Agent] Failed to save agent to database:', error);
            }
        }

        // Always update cache
        agentsCache.set(agent.wallet, agent);

        console.log(`[Agent] Registered: ${agent.wallet.slice(0, 10)}... | Services: ${services.map(s => s.type).join(', ')}`);

        return agent;
    }

    /**
     * Make sure every agent the Python server implements is registered.
     * Runs on boot; safe to repeat (skips service types that already have an active agent).
     */
    static async seedCatalog(): Promise<number> {
        await this.ensureCacheInitialized();
        const activeTypes = new Set(
            Array.from(agentsCache.values())
                .filter((a) => a.active)
                .flatMap((a) => a.services.map((s) => s.type as string))
        );

        let seeded = 0;
        for (const entry of AGENT_CATALOG) {
            const type = entry.services[0].type;
            if (activeTypes.has(type)) continue;
            try {
                await this.register(entry.services, entry.pricing, payoutAddressFor(type));
                seeded++;
            } catch (error) {
                console.error(`[Agent] Failed to seed ${type}:`, error);
            }
        }
        console.log(`[Agent] Seed check complete: ${seeded} registered, ${AGENT_CATALOG.length - seeded} already present`);
        return seeded;
    }

    /**
     * Execute a service by calling the Python agent server.
     * Never fabricates output: failures throw, except that with DEMO_MODE=true a
     * Gemini outage on an LLM agent returns a clearly flagged, free demo response.
     */
    static async execute(
        wallet: string,
        serviceType: string,
        input: unknown,
        options: ExecuteOptions = {}
    ): Promise<ExecutionResult> {
        await this.ensureCacheInitialized();

        const agent = agentsCache.get(wallet);
        if (!agent) throw new Error('Agent not found');
        if (!agent.active) throw new Error('Agent is not active');

        const service = agent.services.find(s => s.type === serviceType);
        if (!service) throw new Error(`Agent does not provide ${serviceType} service`);

        const pricing = agent.pricing.find(p => p.serviceType === serviceType);
        const cost = pricing?.priceUsdc || 0;

        const startTime = Date.now();

        // Try to call the Python agent server
        const agentServerUrl = config.agentServerUrl;

        // Prepare input
        let processedInput = input;

        // Special handling for pdf_loader with DB storage
        if (serviceType === 'pdf_loader') {
            console.log(`[Agent] Input type for pdf_loader: ${typeof input}`);

            let fileId: string | undefined;
            let inputParsed: any = {};

            try {
                if (typeof input === 'string') {
                    console.log(`[Agent] Raw input string: ${input}`);
                    // Try to parse string input
                    try {
                        if (input.trim().startsWith('{')) {
                            inputParsed = JSON.parse(input);
                            fileId = inputParsed.fileId;
                        }
                    } catch (e) {
                        console.warn('[Agent] JSON parse failed, trying regex');
                    }

                    // Regex fallback if JSON parse failed or didn't find ID
                    if (!fileId && input.includes('fileId')) {
                        const match = input.match(/"fileId"\s*:\s*"([^"]+)"/);
                        if (match) fileId = match[1];
                    }
                } else if (typeof input === 'object' && input !== null) {
                    console.log(`[Agent] Input object: ${JSON.stringify(input)}`);
                    // Already an object
                    inputParsed = input;
                    fileId = (input as any).fileId;
                }

                console.log(`[Agent] Extracted fileId: ${fileId}`);

                if (!fileId) {
                    throw new Error('Could not extract fileId from input. Please re-upload the file.');
                }

                if (fileId) {
                    const sql = getSQL();
                    if (sql) {
                        const fileRows = await sql`SELECT data, filename FROM file_uploads WHERE id = ${fileId}`;
                        console.log(`[Agent] DB lookup found ${fileRows.length} rows`);

                        if (fileRows.length > 0) {
                            console.log(`[Agent] Fetched PDF ${fileRows[0].filename} from database for processing`);
                            processedInput = {
                                ...inputParsed,
                                file_content: fileRows[0].data, // Base64 content
                                filename: fileRows[0].filename
                            };
                        } else {
                            // Throw error to stop execution and alert user
                            throw new Error(`File ID ${fileId} not found in database. Upload failed?`);
                        }
                    } else {
                        // Throw error if DB missing
                        throw new Error('[Agent] Database connection unavailable for file retrieval');
                    }
                }
            } catch (e) {
                console.warn('[Agent] Error processing pdf_loader input:', e);
                // Re-throw if it's our specific error
                if (e instanceof Error && e.message.includes('not found in database')) throw e;
                if (e instanceof Error && e.message.includes('Database connection unavailable')) throw e;
            }
        }


        let response: globalThis.Response;
        try {
            response = await fetch(`${agentServerUrl}/execute`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ service_type: serviceType, input: processedInput }),
                signal: options.signal ?? AbortSignal.timeout(120_000),
            });
        } catch (error) {
            if (options.signal?.aborted) throw new TemporaryAgentError('The agent took too long or the run was stopped');
            console.error(`[Agent] Agent server unreachable at ${agentServerUrl}:`, error);
            throw new TemporaryAgentError('Agent server is unreachable');
        }

        const result = await response.json().catch(() => ({})) as {
            success?: boolean; output?: unknown; cost?: number; error?: string; error_type?: string;
        };

        let output: unknown;
        let demoReason: string | undefined;

        if (response.ok && result.success) {
            // Agents report cost 0 when they could not do the work (bad URL, unreadable PDF...)
            if (result.cost === 0) {
                throw new Error(agentErrorMessage(result.output));
            }
            output = result.output;
        } else if (result.error_type === 'llm_unavailable' && config.demoMode && DemoService.supports(serviceType)) {
            const demo = DemoService.respond(serviceType, processedInput);
            if (options.allowDemo === false) {
                throw new TemporaryAgentError(result.error || 'The AI model is unavailable', {
                    success: true, output: demo.output, cost: 0, duration: Date.now() - startTime, demo: true, demoReason: demo.reason,
                });
            }
            output = demo.output;
            demoReason = demo.reason;
            console.warn(`[Agent] DEMO_MODE fallback for ${serviceType}: Gemini unavailable`);
        } else {
            const message = result.error || `Agent server returned ${response.status}`;
            throw response.status === 429 || response.status >= 500 ? new TemporaryAgentError(message) : new Error(message);
        }

        const duration = Date.now() - startTime;

        const charged = demoReason ? 0 : cost;
        console.log(`[Agent] ${wallet.slice(0, 10)}... executed ${serviceType} | Cost: $${charged}${demoReason ? ' (demo, not charged)' : ''}`);

        return { success: true, output, cost: charged, duration, demo: Boolean(demoReason), demoReason };
    }

    // Get all agents
    static async getAll(): Promise<Agent[]> {
        await this.ensureCacheInitialized();
        return Array.from(agentsCache.values()).filter((a) => a.active);
    }

    // Get agents by service type
    static async getByServiceType(serviceType: string): Promise<Agent[]> {
        await this.ensureCacheInitialized();
        return Array.from(agentsCache.values()).filter(
            (a) => a.active && a.services.some((s) => s.type === serviceType)
        );
    }

    // Get agent by wallet address
    static async getByWallet(wallet: string): Promise<Agent | null> {
        await this.ensureCacheInitialized();
        return agentsCache.get(wallet) || null;
    }

    // Update agent reputation
    static async updateReputation(wallet: string, delta: number): Promise<Agent | null> {
        await this.ensureCacheInitialized();

        const agent = agentsCache.get(wallet);
        if (!agent) return null;

        agent.reputation = Math.max(0, Math.min(1000, agent.reputation + delta));
        agentsCache.set(wallet, agent);

        // Update in database
        const sql = getSQL();
        if (sql) {
            try {
                await sql`
                    UPDATE agents SET reputation = ${agent.reputation}, updated_at = NOW()
                    WHERE wallet = ${wallet}
                `;
            } catch (error) {
                console.error('[Agent] Failed to update reputation in database:', error);
            }
        }

        return agent;
    }

    // Deactivate agent
    static async deactivate(wallet: string): Promise<boolean> {
        await this.ensureCacheInitialized();

        const agent = agentsCache.get(wallet);
        if (!agent) return false;

        agent.active = false;
        agentsCache.set(wallet, agent);

        // Update in database
        const sql = getSQL();
        if (sql) {
            try {
                await sql`
                    UPDATE agents SET active = false, updated_at = NOW()
                    WHERE wallet = ${wallet}
                `;
            } catch (error) {
                console.error('[Agent] Failed to deactivate agent in database:', error);
            }
        }

        return true;
    }

    // Get agent count (for debugging)
    static async getCount(): Promise<{ cache: number; database: number }> {
        await this.ensureCacheInitialized();

        let dbCount = 0;
        const sql = getSQL();
        if (sql) {
            try {
                const result = await sql`SELECT COUNT(*) as count FROM agents WHERE active = true`;
                dbCount = parseInt(result[0].count, 10);
            } catch (error) {
                console.error('[Agent] Failed to get count from database:', error);
            }
        }

        return {
            cache: agentsCache.size,
            database: dbCount,
        };
    }

    // Clear all agents (for development/testing)
    static async clearAll(): Promise<number> {
        const sql = getSQL();
        let deleted = 0;

        if (sql) {
            try {
                const result = await sql`DELETE FROM agents RETURNING id`;
                deleted = result.length;
                console.log(`[Agent] Deleted ${deleted} agents from database`);
            } catch (error) {
                console.error('[Agent] Failed to clear agents from database:', error);
            }
        }

        // Clear cache
        agentsCache.clear();
        cacheInitialized = false;

        console.log('[Agent] Cache cleared');
        return deleted;
    }
}
