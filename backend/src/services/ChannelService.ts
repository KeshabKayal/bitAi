import { ethers } from 'ethers';
import { config } from '../config';
import { PaymentChannel, StateUpdate, Transaction } from '../types';
import { generateId } from '../utils/blockchain';

// Off-chain payment-channel ledger (in memory).
// A channel is funded by a verified on-chain deposit; each task payment moves balance
// from payer to payee here with an incrementing state nonce; the payer closes it by
// signing the final state with their wallet.
const channels: Map<string, PaymentChannel> = new Map();
const transactions: Transaction[] = [];

interface ChannelSession {
    sessionId: string;
    channelId: string;
    userAddress: string;
    partnerAddress: string;
    status: 'open' | 'closed';
}

const sessions: Map<string, ChannelSession> = new Map();

export class ChannelService {
    // Open a channel record (called after the deposit has been verified on-chain)
    static async createSession(
        userAddress: string,
        partnerAddress: string,
        userBalance: string,
        partnerBalance: string
    ): Promise<{ sessionId: string; channelId: string }> {
        const channelId = generateId();
        const sessionId = generateId();

        // Store session
        const session: ChannelSession = {
            sessionId,
            channelId,
            userAddress,
            partnerAddress,
            status: 'open',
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

    // Record a payment: an off-chain state update, no gas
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

        console.log(`[Channel] Payment: ${amount} ${from.slice(0, 10)}... -> ${to.slice(0, 10)}... (nonce: ${channel.nonce})`);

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

        console.log(`[Channel] Closed ${channelId.slice(0, 10)}... with payer signature (nonce ${channel.nonce})`);
        return channel;
    }

    // Get all sessions for a specific user address
    static async getUserSessions(userAddress: string): Promise<ChannelSession[]> {
        const userSessions: ChannelSession[] = [];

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

        // ASSUMED costs, not measured: ~$5 per on-chain tx vs ~$0.10 per channel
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


}
