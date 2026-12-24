// ============================================
// Service & Pricing Types
// ============================================

export type ServiceType = 'translation' | 'image_gen' | 'scraper' | 'summarizer' | 'orchestrator' | 'pdf_loader';

export interface Service {
  type: ServiceType;
  description: string;
  inputSchema?: Record<string, string>;
  outputSchema?: Record<string, string>;
}

export interface Pricing {
  serviceType: ServiceType;
  priceUsdc: number;
  unit?: string;
}

// ============================================
// Agent Types
// ============================================

export interface Agent {
  id: string;
  wallet: string;
  services: Service[];
  pricing: Pricing[];
  reputation: number;
  active: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface GetAgentsResponse {
  success: boolean;
  data: Agent[];
}

export interface GetAgentResponse {
  success: boolean;
  data: Agent;
}

export interface ExecuteServiceRequest {
  service_type: ServiceType;
  input: Record<string, unknown>;
}

export interface ExecuteServiceResponse {
  success: boolean;
  data: {
    success: boolean;
    output: unknown;
    cost: number;
    duration: number;
  };
}

export interface UpdateReputationRequest {
  delta: number;
}

// ============================================
// Workflow Types
// ============================================

export interface WorkflowStep {
  serviceType: ServiceType;
  input?: Record<string, unknown>;
  agentWallet?: string;
}

export interface WorkflowStepResult {
  step: number;
  serviceType: ServiceType;
  agentWallet: string;
  input: Record<string, unknown>;
  output: unknown;
  cost: number;
  duration: number;
  demo?: boolean;       // DEMO_MODE fallback because Gemini was unavailable (not charged)
  demoReason?: string;
  attempts?: number;        // more than 1: the step was retried
  fallbackFrom?: string;    // the approved agent, when another one did the step
}

export interface VoucherPayload {
  cumulativeAmount: string; // wei
  signature: string;        // EIP-712 signature by the channel payer
}

export interface ExecuteWorkflowRequest {
  userWallet: string;
  steps: WorkflowStep[];
  channelId: string;
  voucher: VoucherPayload;
}

export interface QuoteWorkflowRequest {
  userWallet: string;
  channelId: string;
  steps: WorkflowStep[];
}

export interface VoucherTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
  types: { Voucher: { name: string; type: string }[] };
  primaryType: 'Voucher';
  message: { channelId: string; cumulativeAmount: string };
}

export interface WorkflowQuote {
  previousAmount: string;   // wei already committed on the channel
  amount: string;           // wei this run costs
  cumulativeAmount: string; // previousAmount + amount: what the voucher authorizes in total
  typedData: VoucherTypedData;
  steps: { serviceType: string; agentWallet: string; priceUsd: number; priceWei: string }[];
}

export interface QuoteWorkflowResponse {
  success: boolean;
  data: WorkflowQuote;
  error?: string;
}

export interface PlatformConfig {
  platformWallet: string;
  chainId: number;
  chainName: string;
  rpcUrl: string;
  explorer: string;
  channelContract: string;
  channelDurationSeconds: number;
  paymentsEnabled: boolean;
}

export interface WorkflowResult {
  success: boolean;
  steps: WorkflowStepResult[];
  finalOutput?: string;       // goal runs: the final outputs combined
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

// Goal orchestrator: goal -> plan -> approval -> paid run
export interface GoalPlanStep {
  id: string;
  service: ServiceType;
  input: { from: string; value?: string }; // "user" (text from the goal) or an earlier step id
  targetLanguage?: string;
  agentWallet: string;
  fallbacks: string[]; // used only if this agent fails; never cost more
  priceUsd: number;
  priceWei: string;
}

export interface GoalPlan {
  feasible: true;
  planId: string;
  goal: string;
  steps: GoalPlanStep[];
  totalUsd: number;
  totalWei: string;
}

export interface InfeasibleGoal {
  feasible: false;
  reason: string;
}

export interface GoalQuote extends WorkflowQuote {
  approvalId: string;
}

export interface GoalPlanResponse {
  success: boolean;
  data: GoalPlan | InfeasibleGoal;
  error?: string;
}

/** Progress of one step, streamed while the plan runs */
export interface StepEvent {
  type: 'step';
  id: string;
  step: number;
  state: 'running' | 'retrying' | 'fallback' | 'done' | 'failed' | 'stopped';
  elapsedMs: number;
  agentWallet?: string;
  message?: string;
  result?: WorkflowStepResult;
}

/** Free trial for visitors without a wallet; limits are per day (UTC) */
export interface TrialStatus {
  available: boolean;
  runsLeft: number;
  limits: { goalLength: number; runsPerVisitor: number; runsTotal: number };
}

/** A started paid run, kept on the server for 7 days; its id is the approval id */
export interface SavedRun {
  id: string;
  goal: string;
  status: 'running' | 'finished';
  steps: GoalPlanStep[];
  progress: StepEvent[];
  result?: WorkflowResult;
}

export interface RunGoalRequest {
  approvalId: string;
  userWallet: string;
  voucher: VoucherPayload;
}

export interface ExecuteWorkflowResponse {
  success: boolean;
  data: WorkflowResult;
  error?: string;
}

export interface PricingComparison {
  wallet: string;
  price: number;
  reputation: number;
  active: boolean;
}

export interface GetPricingResponse {
  success: boolean;
  data: PricingComparison[];
}

// ============================================
// Payment Channel Types
// ============================================

export interface OpenChannelRequest {
  agent_a: string;
  agent_b: string;
  balance_a: string; // wei (18 decimals)
  balance_b: string; // wei (18 decimals)
}

// OpenChannelRequest removed duplicates

export interface OpenChannelResponse {
  success: boolean;
  data: {
    channel_id: string;
    session_id: string;
  };
}

// Amounts are wei as decimal strings
export interface PaymentChannel {
  channelId: string;
  agentA: string;     // payer
  agentB: string;     // payee (platform)
  deposit: string;
  balanceA: string;   // refundable to the payer if closed now
  balanceB: string;   // spent: latest committed voucher
  nonce: number;      // vouchers committed
  status: 'open' | 'closing' | 'settled' | 'reclaimed';
  expiresAt: string;
  openTxHash: string;
  settleTxHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GetChannelResponse {
  success: boolean;
  data: PaymentChannel;
}

export interface SettleChannelRequest {
  channel_id: string;
}

export interface SettleChannelResponse {
  success: boolean;
  data: {
    requires_signing: true;
    channel_id: string;
    payer: string;
    message: string;
  };
}

export interface ConfirmSettlementRequest {
  channel_id: string;
  signature: string;
}

export interface ConfirmSettlementResponse {
  success: boolean;
  data: {
    channel_id: string;
    status: string;
    nonce: number;
    close_tx_hash?: string;
    final_balances: Record<string, string>;
  };
}

// ============================================
// Transaction Types
// ============================================

// One paid step, recorded when its voucher was committed (off-chain, no gas)
export interface Transaction {
  id: string;
  from: string;
  to: string;
  amount: string;     // wei
  serviceType?: ServiceType;
  channelId: string;
  stateNonce: number; // voucher number on the channel
  createdAt: string;
}

export interface GetTransactionsResponse {
  success: boolean;
  data: Transaction[];
}

// ============================================
// Analytics Types
// ============================================

export interface UsageMetrics {
  totalTransactions: number; // committed vouchers
  channels: number;
  closedChannels: number;
  lastUpdated: string;
}

export interface GetSavingsResponse {
  success: boolean;
  data: UsageMetrics;
}

// ============================================
// Health Check Types
// ============================================

export interface HealthResponse {
  status: string;
  timestamp: string;
}

// ============================================
// Wallet Types
// ============================================

export interface WalletConnectRequest {
  address: string;
  signature: string;
  message: string;
}

export interface WalletConnectResponse {
  success: boolean;
  data: {
    address: string;
    verified: boolean;
    balances: {
      eth: string;
      ethWei: string;
    };
  };
}

export interface WalletBalanceResponse {
  success: boolean;
  data: {
    address: string;
    eth: string;
    ethWei: string;
  };
}

export interface WalletChannel {
  channelId: string;
  partnerAddress: string;
  deposit: string;  // wei
  balance: string;  // wei left (refundable)
  spent: string;    // wei
  status: string;
  expiresAt: string;
}

export interface WalletChannelsResponse {
  success: boolean;
  data: {
    address: string;
    channels: WalletChannel[];
    count: number;
  };
}

export interface FundChannelRequest {
  txHash: string;
}

export interface FundChannelResponse {
  success: boolean;
  data: PaymentChannel;
}

// ============================================
// Error Response Type
// ============================================

export interface ErrorResponse {
  success: false;
  error: string;
}

export interface WalletState {
  address: string | null;
  ethBalance: string;
  channels: WalletChannel[];
  isConnecting: boolean;
  isRefreshing: boolean;
  error: string | null;
  network: string | null;
}