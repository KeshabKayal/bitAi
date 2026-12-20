// Agent Message Types - All agent communication uses these formats

export interface AgentMessage {
    id: string;
    type: 'service_request' | 'service_response' | 'payment_request' | 'payment_confirm';
    from: string;
    to: string;
    timestamp: number;
    payload: ServicePayload | PaymentPayload;
    signature: string;
}

export interface ServicePayload {
    serviceType: 'translation' | 'image_gen' | 'scraper' | 'summarizer';
    input: unknown;
    output?: unknown;
    priceUsdc: number;
    status: 'pending' | 'completed' | 'failed';
}

export interface PaymentPayload {
    amountUsdc: number;
    channelId: string;
    stateNonce: number;
    txHash?: string;
}

// Agent Registry Types
export interface Agent {
    id: string;
    wallet: string;
    services: ServiceDef[];
    pricing: PricingDef[];
    reputation: number;
    active: boolean;
    createdAt: Date;
}

export interface ServiceDef {
    type: 'translation' | 'scraper' | 'summarizer' | 'pdf_loader';
    description: string;
    endpoint?: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
}

export interface PricingDef {
    serviceType: string;
    priceUsdc: number;
    unit?: string; // e.g., "per request"
}

// Payment Channel Types
// Amounts are wei as decimal strings (they can exceed Number.MAX_SAFE_INTEGER).
export interface PaymentChannel {
    channelId: string;      // bytes32 id from the PaymentChannel contract
    agentA: string;         // payer (user)
    agentB: string;         // payee (platform)
    deposit: string;
    balanceA: string;       // deposit - spent (refund if closed now)
    balanceB: string;       // spent: cumulative amount of the latest committed voucher
    nonce: number;          // vouchers committed
    status: 'open' | 'closing' | 'settled' | 'reclaimed';
    expiresAt: string;      // ISO time; after it the payer can reclaim on-chain
    openTxHash: string;
    settleTxHash?: string;  // keeper close transaction
    createdAt: Date;
    updatedAt: Date;
}

// Transaction Types
export interface Transaction {
    id: string;
    channelId: string;
    from: string;
    to: string;
    amount: string;         // wei
    serviceType?: string;
    stateNonce: number;
    createdAt: Date;
}

// Analytics Types
export interface UsageMetrics {
    totalTransactions: number;   // committed vouchers (paid runs)
    channels: number;
    closedChannels: number;
    lastUpdated: Date;
}

// API Response Types
export interface ApiResponse<T> {
    success: boolean;
    data?: T;
    error?: string;
}

// ========================================
// Revenue Share Payment Types
// ========================================

export interface WorkflowPayment {
    id: string;
    workflowId: string;
    totalAmount: number;
    participants: ParticipantShare[];
    distributedAt: Date;
}

export interface ParticipantShare {
    agentWallet: string;
    serviceType: string;
    rawWeight: number;
    normalizedWeight: number;
    finalPayment: number;
    metrics: ContributionMetrics;
}

export interface ContributionMetrics {
    complexityScore: number;    // 0.1 - 1.0 based on service type
    processingTimeMs: number;   // Actual time taken
    outputSizeBytes: number;    // Size of output data
    qualityScore: number;       // 0.0 - 1.0 (default 1.0, reduced on issues)
}

export interface Dispute {
    id: string;
    workflowId: string;
    initiator: string;
    reason: 'quality' | 'timeout' | 'incomplete' | 'other';
    status: 'pending' | 'auto_resolved' | 'manual_review' | 'resolved';
    resolution?: 'refund' | 'partial_refund' | 'paid' | 'rejected';
    evidence?: string;
    createdAt: Date;
    resolvedAt?: Date;
}

// Price floors per service type (in USD)
export const PRICE_FLOORS: Record<string, number> = {
    translation: 0.01,
    summarizer: 0.01,
    scraper: 0.005,
    image_gen: 0.03,
    pdf_loader: 0.005,
};

// Complexity scores per service type (base values)
export const COMPLEXITY_SCORES: Record<string, number> = {
    scraper: 0.3,
    summarizer: 0.5,
    translation: 0.6,
    image_gen: 0.8,
};
