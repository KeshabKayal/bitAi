import axios from 'axios';
import type { AxiosResponse } from 'axios';
import type {
  // Health
  HealthResponse,
  // Agents
  GetAgentsResponse,
  GetAgentResponse,
  // Workflows
  ExecuteWorkflowRequest,
  ExecuteWorkflowResponse,
  QuoteWorkflowRequest,
  QuoteWorkflowResponse,
  GetPricingResponse,
  GoalPlanResponse,
  GoalPlanStep,
  GoalQuote,
  RunGoalRequest,
  SavedRun,
  StepEvent,
  TrialStatus,
  WorkflowResult,
  PlatformConfig,
  ServiceType,
  // Payments
  GetChannelResponse,
  SettleChannelRequest,
  Transaction,
  SettleChannelResponse,
  ConfirmSettlementRequest,
  ConfirmSettlementResponse,
  // Analytics
  GetSavingsResponse,
  GetTransactionsResponse,
  // Wallet
  WalletConnectRequest,
  WalletConnectResponse,
  WalletBalanceResponse,
  WalletChannelsResponse,
  FundChannelRequest,
  FundChannelResponse,
} from '../types';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000';

/**
 * POST and read a run's progress: one JSON line per event, then a "result" line.
 * axios can't read a response as it arrives, so this uses fetch.
 */
async function streamRun(
  path: string,
  body: unknown,
  onStep: (event: StepEvent) => void,
  onPlan?: (steps: GoalPlanStep[]) => void
): Promise<WorkflowResult> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    const error = ((await response.json().catch(() => ({}))) as { error?: string }).error;
    throw new Error(error || `The server answered ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: WorkflowResult | null = null;
  const handle = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as StepEvent | { type: 'plan'; steps: GoalPlanStep[] } | { type: 'result'; data: WorkflowResult } | { type: 'error'; error: string } | { type: 'ping' };
    if (event.type === 'step') onStep(event);
    else if (event.type === 'plan') onPlan?.(event.steps);
    else if (event.type === 'result') result = event.data;
    else if (event.type === 'error') throw new Error(event.error);
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    lines.forEach(handle);
    if (done) break;
  }
  handle(buffer);
  if (!result) throw new Error('The connection was lost before the run finished, so its result is unknown.');
  return result;
}

// ============================================
// API Service
// ============================================

export const api = {
  // ============================================
  // Health Check
  // ============================================

  /**
   * Check if the server is running
   * GET /health
   */
  health: (): Promise<AxiosResponse<HealthResponse>> =>
    axios.get(`${API_BASE}/health`),

  /**
   * Chain, contract and channel settings
   * GET /api/wallet/platform-config
   */
  getPlatformConfig: (): Promise<AxiosResponse<{ success: boolean; data: PlatformConfig }>> =>
    axios.get(`${API_BASE}/api/wallet/platform-config`),

  // ============================================
  // Agents
  // ============================================

  /**
   * List all active agents, optionally filter by service type
   * GET /api/agents?service_type=translation
   */
  getAgents: (serviceType?: ServiceType): Promise<AxiosResponse<GetAgentsResponse>> =>
    axios.get(`${API_BASE}/api/agents`, {
      params: serviceType ? { service_type: serviceType } : {},
    }),

  /**
   * Get a specific agent by wallet address
   * GET /api/agents/:wallet
   */
  getAgent: (wallet: string): Promise<AxiosResponse<GetAgentResponse>> =>
    axios.get(`${API_BASE}/api/agents/${wallet}`),

  // ============================================
  // Orchestrator (Multi-Agent Workflows)
  // ============================================

  /**
   * Price a workflow and get the EIP-712 voucher to sign
   * POST /api/orchestrator/quote
   */
  quoteWorkflow: (data: QuoteWorkflowRequest): Promise<AxiosResponse<QuoteWorkflowResponse>> =>
    axios.post(`${API_BASE}/api/orchestrator/quote`, data),

  /**
   * Run a workflow paid by a signed voucher (verified before any agent runs)
   * POST /api/orchestrator/workflow
   */
  executeWorkflow: (data: ExecuteWorkflowRequest): Promise<AxiosResponse<ExecuteWorkflowResponse>> =>
    axios.post(`${API_BASE}/api/orchestrator/workflow`, data),

  /**
   * Turn a goal into a validated, priced plan (runs and charges nothing)
   * POST /api/orchestrator/plan
   */
  planGoal: (goal: string): Promise<AxiosResponse<GoalPlanResponse>> =>
    axios.post(`${API_BASE}/api/orchestrator/plan`, { goal }),

  /**
   * Take a step out of a plan; the server re-checks and re-prices what is left
   * POST /api/orchestrator/plans/remove-step
   */
  removePlanStep: (planId: string, stepId: string): Promise<AxiosResponse<GoalPlanResponse>> =>
    axios.post(`${API_BASE}/api/orchestrator/plans/remove-step`, { planId, stepId }),

  /**
   * Approve a plan and get the one voucher that covers it
   * POST /api/orchestrator/plans/approve
   */
  approvePlan: (data: { planId: string; userWallet: string; channelId: string }): Promise<AxiosResponse<{ success: boolean; data: GoalQuote; error?: string }>> =>
    axios.post(`${API_BASE}/api/orchestrator/plans/approve`, data),

  /**
   * Run an approved plan, paid by its signed voucher. onStep is called as each step progresses.
   * POST /api/orchestrator/plans/run
   */
  runPlan: (data: RunGoalRequest, onStep: (event: StepEvent) => void): Promise<WorkflowResult> =>
    streamRun('/api/orchestrator/plans/run', data, onStep),

  /**
   * A started paid run: progress so far, or the saved result
   * GET /api/orchestrator/plans/runs/:id
   */
  getRun: (id: string): Promise<AxiosResponse<{ success: boolean; data: SavedRun }>> =>
    axios.get(`${API_BASE}/api/orchestrator/plans/runs/${id}`),

  /**
   * Free trial: availability and runs left today
   * GET /api/orchestrator/trial
   */
  getTrial: (): Promise<AxiosResponse<{ success: boolean; data: TrialStatus }>> =>
    axios.get(`${API_BASE}/api/orchestrator/trial`),

  /**
   * Free trial: plan and run one short goal, no wallet and no payment
   * POST /api/orchestrator/trial
   */
  runTrial: (goal: string, onPlan: (steps: GoalPlanStep[]) => void, onStep: (event: StepEvent) => void): Promise<WorkflowResult> =>
    streamRun('/api/orchestrator/trial', { goal }, onStep, onPlan),

  /**
   * Compare pricing for a service across all available agents
   * GET /api/orchestrator/pricing/:serviceType
   */
  getPricing: (serviceType: ServiceType): Promise<AxiosResponse<GetPricingResponse>> =>
    axios.get(`${API_BASE}/api/orchestrator/pricing/${serviceType}`),

  // ============================================
  // Payments (PaymentChannel contract)
  // ============================================

  /**
   * Get channel state
   * GET /api/payments/channel/:channelId
   */
  getChannel: (channelId: string): Promise<AxiosResponse<GetChannelResponse>> =>
    axios.get(`${API_BASE}/api/payments/channel/${channelId}`),

  /**
   * Get the close request the payer signs (gas-free) before the keeper closes on-chain
   * POST /api/payments/settle
   */
  settleChannel: (data: SettleChannelRequest): Promise<AxiosResponse<SettleChannelResponse>> =>
    axios.post(`${API_BASE}/api/payments/settle`, data),

  /**
   * Keeper closes the channel on-chain with the latest voucher, after checking the payer's signature
   * POST /api/payments/settle/confirm
   */
  confirmSettlement: (data: ConfirmSettlementRequest): Promise<AxiosResponse<ConfirmSettlementResponse>> =>
    axios.post(`${API_BASE}/api/payments/settle/confirm`, data),

  /**
   * Get transactions for a specific channel
   * GET /api/payments/channel/:channelId/transactions
   */
  getChannelTransactions: (channelId: string, limit = 50, offset = 0): Promise<AxiosResponse<{ success: boolean; data: { channelId: string; transactions: Transaction[]; count: number } }>> =>
    axios.get(`${API_BASE}/api/payments/channel/${channelId}/transactions`, {
      params: { limit, offset },
    }),

  // ============================================
  // Analytics
  // ============================================

  /**
   * Usage counts (paid runs, channels); gas comparisons come from benchmarks/
   * GET /api/analytics/savings
   */
  getSavings: (): Promise<AxiosResponse<GetSavingsResponse>> =>
    axios.get(`${API_BASE}/api/analytics/savings`),

  /**
   * Get transaction history from database
   * GET /api/analytics/transactions?limit=50&offset=0
   */
  getTransactions: (
    limit = 50,
    offset = 0
  ): Promise<AxiosResponse<GetTransactionsResponse>> =>
    axios.get(`${API_BASE}/api/analytics/transactions`, {
      params: { limit, offset },
    }),

  // ============================================
  // Wallet (User Wallet Integration)
  // ============================================

  /**
   * Connect and verify wallet ownership via signature
   * POST /api/wallet/connect
   */
  connectWallet: (data: WalletConnectRequest): Promise<AxiosResponse<WalletConnectResponse>> =>
    axios.post(`${API_BASE}/api/wallet/connect`, data),

  /**
   * Get wallet balances (ETH)
   * GET /api/wallet/:address/balance
   */
  getWalletBalance: (address: string): Promise<AxiosResponse<WalletBalanceResponse>> =>
    axios.get(`${API_BASE}/api/wallet/${address}/balance`),

  /**
   * Get the wallet's payment channels
   * GET /api/wallet/:address/channels
   */
  getWalletChannels: (address: string): Promise<AxiosResponse<WalletChannelsResponse>> =>
    axios.get(`${API_BASE}/api/wallet/${address}/channels`),

  /**
   * Register a channel the user opened with PaymentChannel.open()
   * POST /api/wallet/:address/fund-channel
   */
  fundWalletChannel: (
    address: string,
    data: FundChannelRequest
  ): Promise<AxiosResponse<FundChannelResponse>> =>
    axios.post(`${API_BASE}/api/wallet/${address}/fund-channel`, data),
};
