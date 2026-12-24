import { ethers } from 'ethers';
import { PricingDef, ServiceDef } from '../types';

export interface CatalogAgent {
    services: ServiceDef[];
    pricing: PricingDef[];
}

// The agents actually implemented by the Python agent server (agents/agent_server.py).
export const AGENT_CATALOG: CatalogAgent[] = [
    {
        services: [{ type: 'translation', description: 'English <-> Hindi translation using Gemini', endpoint: '/execute' }],
        pricing: [{ serviceType: 'translation', priceUsdc: 0.05, unit: 'per request' }],
    },
    {
        services: [{ type: 'summarizer', description: 'Text summarization that keeps key technical terms (Gemini)', endpoint: '/execute' }],
        pricing: [{ serviceType: 'summarizer', priceUsdc: 0.03, unit: 'per request' }],
    },
    {
        services: [{ type: 'scraper', description: 'Fetches a public web page and extracts its main text', endpoint: '/execute' }],
        pricing: [{ serviceType: 'scraper', priceUsdc: 0.02, unit: 'per request' }],
    },
    {
        services: [{ type: 'pdf_loader', description: 'Extracts text from an uploaded PDF', endpoint: '/execute' }],
        pricing: [{ serviceType: 'pdf_loader', priceUsdc: 0.01, unit: 'per request' }],
    },
];

/**
 * Payout address for a seeded agent.
 * Override per service with SEED_AGENT_WALLETS="translation=0x...,summarizer=0x...".
 * Otherwise a deterministic placeholder address is derived from the service type.
 * Nobody holds a key for a placeholder address, so use real addresses for anything
 * that pays agents on-chain.
 */
export function payoutAddressFor(serviceType: string, overrides = process.env.SEED_AGENT_WALLETS || ''): string {
    for (const pair of overrides.split(',')) {
        const [type, address] = pair.split('=').map((s) => s.trim());
        if (type === serviceType && address && ethers.isAddress(address)) {
            return ethers.getAddress(address);
        }
    }
    const hash = ethers.keccak256(ethers.toUtf8Bytes(`rogue-capital:agent:${serviceType}`));
    return ethers.getAddress('0x' + hash.slice(-40));
}

/** What a service takes in and gives back. The planner may only connect compatible kinds. */
export type DataKind = 'url' | 'text' | 'file';

export interface ServiceCapability {
    description: string;
    accepts: DataKind[];
    produces: DataKind;
    params?: Record<string, readonly string[]>;
    /** false: can't be started from a typed goal (pdf_loader needs an uploaded file) */
    plannable: boolean;
}

export const TARGET_LANGUAGES = ['Hindi', 'English'] as const;
export type TargetLanguage = (typeof TARGET_LANGUAGES)[number];

export const SERVICE_CAPABILITIES: Record<string, ServiceCapability> = {
    scraper: { description: 'Fetches one public web page and extracts its main text.', accepts: ['url'], produces: 'text', plannable: true },
    summarizer: { description: 'Summarizes text in 3-4 sentences.', accepts: ['text'], produces: 'text', plannable: true },
    translation: {
        description: 'Translates text between English and Hindi only.',
        accepts: ['text'],
        produces: 'text',
        params: { targetLanguage: TARGET_LANGUAGES },
        plannable: true,
    },
    pdf_loader: { description: 'Extracts text from an uploaded PDF.', accepts: ['file'], produces: 'text', plannable: false },
};
