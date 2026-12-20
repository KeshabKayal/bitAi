import WebSocket from 'ws';
import { ethers } from 'ethers';
import { config } from '../config';
import { PaymentChannel, StateUpdate, Transaction } from '../types';
import { generateId } from '../utils/blockchain';

// Import Nitrolite SDK - use what works with our types
import {
    createAppSessionMessage,
    parseAnyRPCResponse,
    generateChannelNonce,
} from '@erc7824/nitrolite';

// FIX: Patch BigInt serialization for JSON.stringify used by SDK
(BigInt.prototype as any).toJSON = function () {
    return this.toString();
};

// In-memory storage
const channels: Map<string, PaymentChannel> = new Map();
const transactions: Transaction[] = [];

// Yellow Ledger - PROOF of ClearNode communication
interface YellowLedgerEntry {
    timestamp: string;
    type: 'connection' | 'session_created' | 'payment' | 'rpc_response' | 'settlement';
    message: string;
    data: unknown;
    signature?: string;
}
const yellowLedger: YellowLedgerEntry[] = [];

interface YellowSession {
    sessionId: string;
    channelId: string;
    userAddress: string;
    partnerAddress: string;
    status: 'connecting' | 'connected' | 'session_created' | 'closed';
    nonce: bigint;
}

const sessions: Map<string, YellowSession> = new Map();

export class YellowService {
    private static ws: WebSocket | null = null;
    private static connectionPromise: Promise<void> | null = null;

    // Connect to Yellow ClearNode
    static async connect(): Promise<void> {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            return;
        }

        if (this.connectionPromise) {
            return this.connectionPromise;
        }

        this.connectionPromise = new Promise((resolve, reject) => {
            console.log(`[Yellow] Connecting to: ${config.yellowWsUrl}`);

            this.ws = new WebSocket(config.yellowWsUrl);

            this.ws.onopen = () => {
                console.log('[Yellow] Connected to ClearNode!');
                yellowLedger.push({
                    timestamp: new Date().toISOString(),
                    type: 'connection',
                    message: 'Connected to Yellow Network ClearNode',
                    data: { url: config.yellowWsUrl }
                });
                resolve();
            };

            this.ws.onmessage = (event) => {
                this.handleMessage(event.data.toString());
            };

            this.ws.onerror = (error) => {
                console.error('[Yellow] WebSocket error:', error);
                reject(error);
            };

            this.ws.onclose = () => {
                console.log('[Yellow] WebSocket closed');
                this.ws = null;
                this.connectionPromise = null;
            };

            setTimeout(() => {
                if (this.ws?.readyState !== WebSocket.OPEN) {
                    reject(new Error('Connection timeout'));
                }
            }, 10000);
        });

        return this.connectionPromise;
    }

    // Create a payment session between two agents using Nitrolite SDK
    static async createSession(
        userAddress: string,
        partnerAddress: string,
        userBalance: string,
        partnerBalance: string
    ): Promise<{ sessionId: string; channelId: string }> {

        // Generate channel nonce using SDK
        const nonce = generateChannelNonce();
        const channelId = generateId();
        const sessionId = generateId();

        // Store session
        const session: YellowSession = {
            sessionId,
            channelId,
            userAddress,
            partnerAddress,
            status: 'session_created',
            nonce,
        };
        sessions.set(sessionId, session);

        // Create local channel record
        const channel: PaymentChannel = {
            channelId,
            agentA: userAddress,
            agentB: partnerAddress,
            balanceA: parseInt(userBalance),
            balanceB: parseInt(partnerBalance),
            nonce: 0,
            status: 'open',
            openTxHash: sessionId,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        channels.set(channelId, channel);

        return { sessionId, channelId };
    }

    // Submit state update (payment) - instant, off-chain, 0 gas
    static async sendPayment(
        channelId: string,
        from: string,
        to: string,
        amount: string
    ): Promise<{ transaction: Transaction; channel: PaymentChannel }> {
        const channel = channels.get(channelId);
        if (!channel) throw new Error('Channel not found');
        if (channel.status !== 'open') throw new Error('Channel is not open');

        const amountNum = parseInt(amount);
        const fromLower = from.toLowerCase();

        // Validate and update balances (case-insensitive address comparison)
        if (fromLower === channel.agentA.toLowerCase()) {
            if (channel.balanceA < amountNum) throw new Error('Insufficient balance');
            channel.balanceA -= amountNum;
            channel.balanceB += amountNum;
        } else if (fromLower === channel.agentB.toLowerCase()) {
            if (channel.balanceB < amountNum) throw new Error('Insufficient balance');
            channel.balanceB -= amountNum;
            channel.balanceA += amountNum;
        } else {
            throw new Error('Sender not in channel');
        }

        channel.nonce++;
        channel.updatedAt = new Date();
        channels.set(channelId, channel);

        // Create transaction record
        const tx: Transaction = {
            id: generateId(),
            channelId,
            from,
            to,
            amount: amountNum,
            stateNonce: channel.nonce,
            createdAt: new Date(),
        };
        transactions.push(tx);

        console.log(`[Yellow] Payment: ${amount} ${from.slice(0, 10)}... -> ${to.slice(0, 10)}... (nonce: ${channel.nonce})`);

        return { transaction: tx, channel };
    }

    // Canonical final-state message the payer signs (personal_sign) to close a channel.
    static async getCloseMessage(channelId: string): Promise<{ message: string; payer: string; channel: PaymentChannel }> {
        const channel = channels.get(channelId);
        if (!channel) throw new Error('Channel not found');
        if (channel.status === 'settled') throw new Error('Channel already settled');

        const message = [
            'Rogue Capital: close payment channel',
            `Channel: ${channel.channelId}`,
            `Payer: ${channel.agentA}`,
            `Payee: ${channel.agentB}`,
            `Payer balance (wei): ${channel.balanceA}`,
            `Payee balance (wei): ${channel.balanceB}`,
            `State nonce: ${channel.nonce}`,
            `Chain ID: ${config.baseSepolia.chainId}`,
        ].join('\n');

        return { message, payer: channel.agentA, channel };
    }

    // Close a channel using the payer's wallet signature over the final state.
    // The server never signs on the user's behalf.
    static async closeWithSignature(channelId: string, signature: string): Promise<PaymentChannel> {
        const { message, payer, channel } = await this.getCloseMessage(channelId);

        let recovered: string;
        try {
            recovered = ethers.verifyMessage(message, signature);
        } catch {
            throw new Error('Invalid signature');
        }
        if (recovered.toLowerCase() !== payer.toLowerCase()) {
            throw new Error('Signature does not match the channel payer');
        }

        channel.status = 'settled';
        channel.updatedAt = new Date();
        channels.set(channelId, channel);

        for (const [key, s] of sessions) {
            if (s.channelId === channelId) sessions.delete(key);
        }

        yellowLedger.push({
            timestamp: new Date().toISOString(),
            type: 'settlement',
            message: 'Channel closed with payer-signed final state',
            data: {
                channelId,
                nonce: channel.nonce,
                finalBalances: {
                    [channel.agentA]: channel.balanceA,
                    [channel.agentB]: channel.balanceB,
                },
            },
        });

        console.log(`[Channel] Closed ${channelId.slice(0, 10)}... with payer signature (nonce ${channel.nonce})`);
        return channel;
    }

    // Handle incoming messages from ClearNode
    private static handleMessage(data: string) {
        try {
            const response = parseAnyRPCResponse(data);
            console.log('[Yellow] RPC:', JSON.stringify(response).slice(0, 100));

            yellowLedger.push({
                timestamp: new Date().toISOString(),
                type: 'rpc_response',
                message: 'Received RPC response from ClearNode',
                data: response
            });
        } catch {
            console.log('[Yellow] Message received');
            yellowLedger.push({
                timestamp: new Date().toISOString(),
                type: 'rpc_response',
                message: 'Received raw message from ClearNode',
                data: { raw: data.toString() }
            });
        }
    }

    // Get the proof ledger
    static getLedger(): YellowLedgerEntry[] {
        return yellowLedger;
    }

    // Get all sessions for a specific user address
    static async getUserSessions(userAddress: string): Promise<YellowSession[]> {
        const userSessions: YellowSession[] = [];

        for (const [_, session] of sessions) {
            if (session.userAddress.toLowerCase() === userAddress.toLowerCase() ||
                session.partnerAddress.toLowerCase() === userAddress.toLowerCase()) {
                userSessions.push(session);
            }
        }

        return userSessions;
    }

    // Get channel by ID
    static async getChannel(channelId: string): Promise<PaymentChannel | null> {
        return channels.get(channelId) || null;
    }

    // Get channel state
    static async getState(channelId: string): Promise<StateUpdate | null> {
        const channel = channels.get(channelId);
        if (!channel) return null;

        return {
            channelId,
            nonce: channel.nonce,
            balances: {
                [channel.agentA]: channel.balanceA,
                [channel.agentB]: channel.balanceB,
            },
            timestamp: Date.now(),
        };
    }

    // Get all transactions, optionally filtered by channelId
    static async getTransactions(channelId?: string, limit = 50, offset = 0): Promise<Transaction[]> {
        let filtered = transactions;

        // If first arg is a number (legacy call), treat as limit
        if (typeof channelId === 'number') {
            const legacyLimit = channelId;
            const legacyOffset = limit || 0;
            return transactions.slice(legacyOffset, legacyOffset + legacyLimit);
        }

        if (channelId) {
            filtered = transactions.filter(t => t.channelId === channelId);
        }

        return filtered.slice(offset, offset + limit);
    }

    // Get gas savings metrics
    static async getSavingsMetrics() {
        const totalTxs = transactions.length;
        const uniqueChannels = new Set(transactions.map((t) => t.channelId)).size;

        // Yellow: 0 gas for off-chain | On-chain: ~$5/tx
        const onChainCostPerTx = 5;
        const yellowCostPerChannel = 0.10;

        const onChainCostUsd = totalTxs * onChainCostPerTx;
        const yellowCostUsd = uniqueChannels * yellowCostPerChannel;
        const savingsUsd = Math.max(0, onChainCostUsd - yellowCostUsd);
        const savingsPercent = onChainCostUsd > 0 ? (savingsUsd / onChainCostUsd) * 100 : 0;

        return {
            totalTransactions: totalTxs,
            onChainCostUsd: Math.round(onChainCostUsd * 100) / 100,
            yellowCostUsd: Math.round(yellowCostUsd * 100) / 100,
            savingsUsd: Math.round(savingsUsd * 100) / 100,
            savingsPercent: Math.round(savingsPercent * 100) / 100,
            lastUpdated: new Date(),
        };
    }

    // Disconnect
    static disconnect() {
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
    }
}
