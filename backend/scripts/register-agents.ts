import { config } from 'dotenv';
config();

import { AGENT_CATALOG, payoutAddressFor } from '../src/config/agentCatalog';

const API_BASE = process.env.API_BASE || 'http://localhost:5000';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

async function getExistingTypes(): Promise<string[]> {
    const response = await fetch(`${API_BASE}/api/agents`);
    const data = await response.json() as { success: boolean; data?: { services: { type: string }[] }[] };
    return data.success && data.data ? data.data.map((a) => a.services[0]?.type).filter(Boolean) : [];
}

async function registerAgents() {
    if (!ADMIN_TOKEN) {
        console.error('ADMIN_TOKEN is not set');
        process.exit(1);
    }

    const existing = await getExistingTypes();
    let registered = 0;

    for (const agent of AGENT_CATALOG) {
        const type = agent.services[0].type;
        if (existing.includes(type)) {
            console.log(`[SKIP] ${type} already registered`);
            continue;
        }

        const response = await fetch(`${API_BASE}/api/agents/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
            body: JSON.stringify({ ...agent, wallet: payoutAddressFor(type) }),
        });
        const data = await response.json() as { success: boolean; error?: string; data?: { wallet: string } };

        if (data.success) {
            console.log(`[OK] ${type} -> ${data.data?.wallet}`);
            registered++;
        } else {
            console.error(`[FAIL] ${type}: ${data.error}`);
        }
    }

    console.log(`Done. Registered ${registered}.`);
}

registerAgents();
