import { Interface, getAddress, toBeHex } from 'ethers';
import { api } from './api';
import type { GoalPlan, GoalQuote, PlatformConfig, RunGoalRequest, WorkflowQuote, WorkflowStep, WorkflowResult } from '../types';

// Mirrors contracts/src/PaymentChannel.sol
const channelInterface = new Interface([
    'function open(uint64 duration) payable returns (bytes32)',
    'function reclaim(bytes32 channelId)',
]);

const VOUCHER_DOMAIN_NAME = 'RogueCapitalPaymentChannel';
const VOUCHER_DOMAIN_VERSION = '1';

function ethereum() {
    if (!window.ethereum) throw new Error('MetaMask is required');
    return window.ethereum;
}

let cachedConfig: PlatformConfig | null = null;
export async function getPlatformConfig(): Promise<PlatformConfig> {
    if (!cachedConfig) cachedConfig = (await api.getPlatformConfig()).data.data;
    return cachedConfig;
}

/** Switch the wallet to the backend's chain, adding it if the wallet doesn't know it. */
export async function ensureChain(cfg: PlatformConfig): Promise<void> {
    const eth = ethereum();
    const target = toBeHex(cfg.chainId);
    const current = (await eth.request({ method: 'eth_chainId' })) as string;
    if (BigInt(current) === BigInt(cfg.chainId)) return;
    try {
        await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: target }] });
    } catch (error: unknown) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 4902) {
            await eth.request({
                method: 'wallet_addEthereumChain',
                params: [{
                    chainId: target,
                    chainName: cfg.chainName,
                    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
                    rpcUrls: [cfg.rpcUrl],
                    blockExplorerUrls: cfg.explorer ? [cfg.explorer] : undefined,
                }],
            });
        } else {
            throw new Error(`Switch your wallet to ${cfg.chainName} to continue`);
        }
    }
}

async function waitForReceipt(txHash: string, timeoutMs = 120_000): Promise<{ status: string }> {
    const eth = ethereum();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const receipt = (await eth.request({ method: 'eth_getTransactionReceipt', params: [txHash] })) as { status: string } | null;
        if (receipt) {
            if (BigInt(receipt.status) !== 1n) throw new Error('Transaction reverted');
            return receipt;
        }
        await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error('Timed out waiting for the transaction to be mined');
}

/** onWalletRequest runs once the transaction request has really gone to the wallet. */
async function sendContractTx(from: string, cfg: PlatformConfig, data: string, valueWei = 0n, onWalletRequest?: () => void): Promise<string> {
    await ensureChain(cfg);
    const request = ethereum().request({
        method: 'eth_sendTransaction',
        params: [{ from, to: cfg.channelContract, data, value: toBeHex(valueWei) }],
    });
    onWalletRequest?.();
    const txHash = (await request) as string;
    await waitForReceipt(txHash);
    return txHash;
}

/**
 * One on-chain transaction: deposit into the contract. Then the backend registers it.
 * If opening is refused (payments off, platform wallet, wrong chain), the wallet is never asked
 * and onWalletRequest is not called.
 */
export async function openChannel(address: string, depositWei: bigint, onWalletRequest?: () => void): Promise<string> {
    const cfg = await getPlatformConfig();
    if (!cfg.paymentsEnabled) throw new Error('Payments are disabled: the backend has no channel contract configured');
    if (cfg.platformWallet && getAddress(cfg.platformWallet) === getAddress(address)) {
        // The payee would pay itself: every task would look free and the close would return everything
        throw new Error('This wallet is the platform (payee) wallet. Switch to a different account to open a channel.');
    }
    const data = channelInterface.encodeFunctionData('open', [cfg.channelDurationSeconds]);
    const txHash = await sendContractTx(address, cfg, data, depositWei, onWalletRequest);
    await api.fundWalletChannel(address, { txHash });
    return txHash;
}

/** After expiry, the payer takes back everything not covered by a voucher (no backend needed). */
export async function reclaimChannel(address: string, channelId: string): Promise<string> {
    const cfg = await getPlatformConfig();
    return sendContractTx(address, cfg, channelInterface.encodeFunctionData('reclaim', [channelId]));
}

/**
 * Check a quote before signing: it must be for this contract, chain and channel, and raise
 * the cumulative total by exactly the sum of the listed step prices. The server can't get a
 * signature for more than the user is shown.
 */
export function validateQuote(quote: WorkflowQuote, cfg: PlatformConfig, channelId: string): void {
    const { domain, message, primaryType } = quote.typedData;
    const fail = (why: string) => { throw new Error(`Refusing to sign payment voucher: ${why}`); };
    if (primaryType !== 'Voucher') fail('unexpected type');
    if (domain.name !== VOUCHER_DOMAIN_NAME || domain.version !== VOUCHER_DOMAIN_VERSION) fail('unexpected domain');
    if (BigInt(domain.chainId) !== BigInt(cfg.chainId)) fail('wrong chain');
    if (getAddress(domain.verifyingContract) !== getAddress(cfg.channelContract)) fail('wrong contract');
    if (message.channelId.toLowerCase() !== channelId.toLowerCase()) fail('wrong channel');
    const stepsTotal = quote.steps.reduce((sum, s) => sum + BigInt(s.priceWei), 0n);
    if (BigInt(quote.amount) !== stepsTotal) fail('amount does not match the step prices');
    if (BigInt(message.cumulativeAmount) !== BigInt(quote.previousAmount) + stepsTotal) fail('cumulative amount is wrong');
    if (BigInt(quote.cumulativeAmount) !== BigInt(message.cumulativeAmount)) fail('inconsistent quote');
}

/** Sign the voucher with the user's wallet: an EIP-712 signature, no transaction, no gas. */
export async function signVoucher(address: string, quote: WorkflowQuote): Promise<string> {
    const { domain, types, message, primaryType } = quote.typedData;
    const payload = {
        domain,
        types: {
            EIP712Domain: [
                { name: 'name', type: 'string' },
                { name: 'version', type: 'string' },
                { name: 'chainId', type: 'uint256' },
                { name: 'verifyingContract', type: 'address' },
            ],
            ...types,
        },
        primaryType,
        message,
    };
    return (await ethereum().request({
        method: 'eth_signTypedData_v4',
        params: [address, JSON.stringify(payload)],
    })) as string;
}

/** Quote, show/check the price, sign the voucher, run. The backend verifies before running agents. */
export async function runPaidWorkflow(
    address: string,
    channelId: string,
    steps: WorkflowStep[],
    onQuote?: (quote: WorkflowQuote) => void
): Promise<WorkflowResult> {
    const cfg = await getPlatformConfig();
    await ensureChain(cfg);
    const quote = (await api.quoteWorkflow({ userWallet: address, channelId, steps })).data.data;
    validateQuote(quote, cfg, channelId);
    onQuote?.(quote);
    const signature = await signVoucher(address, quote);
    const response = await api.executeWorkflow({
        userWallet: address,
        channelId,
        steps,
        voucher: { cumulativeAmount: quote.cumulativeAmount, signature },
    });
    return response.data.data;
}

/**
 * Approve a plan, check that its voucher is for exactly the total on screen, and sign it.
 * One signature covers the whole plan.
 */
export async function approvePlan(
    address: string,
    channelId: string,
    plan: GoalPlan,
    onQuote?: (quote: GoalQuote) => void
): Promise<RunGoalRequest> {
    const cfg = await getPlatformConfig();
    await ensureChain(cfg);
    const quote = (await api.approvePlan({ planId: plan.planId, userWallet: address, channelId })).data.data;
    validateQuote(quote, cfg, channelId);
    if (BigInt(quote.amount) !== BigInt(plan.totalWei)) {
        throw new Error('Refusing to sign payment voucher: the price is not the total you approved');
    }
    onQuote?.(quote);
    const signature = await signVoucher(address, quote);
    return { approvalId: quote.approvalId, userWallet: address, voucher: { cumulativeAmount: quote.cumulativeAmount, signature } };
}

/** Gas-free close request; the keeper submits the latest voucher on-chain. */
export async function closeChannel(address: string, channelId: string): Promise<{ closeTxHash?: string }> {
    const prep = (await api.settleChannel({ channel_id: channelId })).data.data;
    if (prep.payer.toLowerCase() !== address.toLowerCase()) throw new Error('Only the channel payer can close this channel');
    const signature = (await ethereum().request({ method: 'personal_sign', params: [prep.message, address] })) as string;
    const result = (await api.confirmSettlement({ channel_id: channelId, signature })).data.data;
    return { closeTxHash: result.close_tx_hash };
}

/** Format a wei amount (string or bigint) as ETH without float rounding surprises. */
export function formatWei(wei: string | bigint | number, decimals = 6): string {
    const value = BigInt(wei);
    const negative = value < 0n;
    const abs = negative ? -value : value;
    const whole = abs / 10n ** 18n;
    const fraction = (abs % 10n ** 18n).toString().padStart(18, '0').slice(0, decimals);
    return `${negative ? '-' : ''}${whole}.${fraction}`;
}

export function explorerTx(cfg: PlatformConfig | null, txHash: string): string | null {
    return cfg?.explorer ? `${cfg.explorer.replace(/\/$/, '')}/tx/${txHash}` : null;
}
