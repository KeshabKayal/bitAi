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
  GoalQuote,
  RunGoalRequest,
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
   * Run an approved plan, paid by its signed voucher
   * POST /api/orchestrator/plans/run
   */
  runPlan: (data: RunGoalRequest): Promise<AxiosResponse<ExecuteWorkflowResponse>> =>
    axios.post(`${API_BASE}/api/orchestrator/plans/run`, data),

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
