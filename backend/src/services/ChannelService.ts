import { ethers } from 'ethers';
import { config } from '../config';
import { PaymentChannel, Transaction } from '../types';
import { generateId } from '../utils/blockchain';
import { getSQL } from './DatabaseService';
import {
    channelInterface,
    channelsEnabled,
    getChannelContract,
    getProvider,
    keeperContract,
    voucherDomain,
    VOUCHER_TYPES,
} from '../chain/paymentChannel';

/**
 * Payment channels backed by the PaymentChannel contract.
 *
 * - A user opens a channel on-chain (deposit + expiry); the backend registers it from the
 *   ChannelOpened event and the contract state.
 * - For each workflow run the user signs an EIP-712 voucher for the new cumulative total.
 *   The backend verifies it BEFORE any agent runs and commits it only if the run succeeds.
 * - On close, the keeper submits the latest committed voucher; the contract pays the payee
 *   exactly that amount and refunds the rest to the user.
 */

type ChannelStatus = 'open' | 'closing' | 'settled' | 'reclaimed';

interface ChannelRecord {
    channelId: string;
    payer: string;
    payee: string;
    deposit: bigint;
    spent: bigint; // cumulative amount of the latest committed voucher
    latestSignature?: string; // payer signature over (channelId, spent)
    nonce: number; // vouchers committed
    expiresAt: Date;
    status: ChannelStatus;
    openTxHash: string;
    closeTxHash?: string;
    createdAt: Date;
    updatedAt: Date;
}

const channels = new Map<string, ChannelRecord>();
const transactions: Transaction[] = [];
const locks = new Set<string>();

// Stop accepting vouchers shortly before expiry so the keeper still has time to close.
const VOUCHER_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
// The keeper closes channels with unpaid vouchers when they get this close to expiry.
const KEEPER_CLOSE_WINDOW_MS = 30 * 60 * 1000;
const HALF_ORDER = BigInt('0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0');

function toPublic(rec: ChannelRecord): PaymentChannel {
    return {
        channelId: rec.channelId,
        agentA: rec.payer,
        agentB: rec.payee,
        deposit: rec.deposit.toString(),
        balanceA: (rec.deposit - rec.spent).toString(),
        balanceB: rec.spent.toString(),
        nonce: rec.nonce,
        status: rec.status,
        expiresAt: rec.expiresAt.toISOString(),
        openTxHash: rec.openTxHash,
        settleTxHash: rec.closeTxHash,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
    };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToRecord(row: any): ChannelRecord {
    return {
        channelId: String(row.channel_id).toLowerCase(),
        payer: row.agent_a,
        payee: row.agent_b,
        deposit: BigInt(row.deposit),
        spent: BigInt(row.balance_b),
        latestSignature: row.voucher_signature ?? undefined,
        nonce: Number(row.nonce),
        expiresAt: new Date(row.expires_at),
        status: row.status,
        openTxHash: row.session_id,
        closeTxHash: row.close_tx_hash ?? undefined,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at ?? row.created_at),
    };
}

/**
 * The channel as the database has it. With a database the row is the source of truth: another
 * process (a restarted or redeployed container, a second instance) may have committed vouchers
 * since this process last looked, so every quote, verify, commit and close starts here.
 * Without a database the in-memory record is all there is.
 */
async function load(channelId: string): Promise<ChannelRecord> {
    const key = channelId.toLowerCase();
    const sql = getSQL();
    if (sql) {
        const rows = await sql`
            SELECT channel_id, session_id, agent_a, agent_b, balance_b, nonce, status, deposit,
                   expires_at, voucher_signature, close_tx_hash, created_at, updated_at
            FROM payment_channels
            WHERE channel_id = ${key} AND deposit IS NOT NULL
        `;
        if (rows.length > 0) {
            const rec = rowToRecord(rows[0]);
            channels.set(key, rec);
            return rec;
        }
    }
    return requireRecord(key);
}

/**
 * Write the record. A stale process must never roll the row back: an older voucher (lower nonce)
 * or an open status over a closed channel is ignored.
 */
async function persist(rec: ChannelRecord): Promise<void> {
    const sql = getSQL();
    if (!sql) return;
    const settledAt = rec.status === 'settled' || rec.status === 'reclaimed' ? new Date() : null;
    await sql`
        INSERT INTO payment_channels
            (channel_id, session_id, agent_a, agent_b, balance_a, balance_b, nonce, status,
             deposit_tx_hash, deposit, expires_at, voucher_signature, close_tx_hash,
             created_at, updated_at, settled_at)
        VALUES
            (${rec.channelId}, ${rec.openTxHash}, ${rec.payer}, ${rec.payee},
             ${(rec.deposit - rec.spent).toString()}, ${rec.spent.toString()}, ${rec.nonce}, ${rec.status},
             ${rec.openTxHash.toLowerCase()}, ${rec.deposit.toString()}, ${rec.expiresAt},
             ${rec.latestSignature ?? null}, ${rec.closeTxHash ?? null},
             ${rec.createdAt}, NOW(), ${settledAt})
        ON CONFLICT (channel_id) DO UPDATE SET
            balance_a = EXCLUDED.balance_a,
            balance_b = EXCLUDED.balance_b,
            nonce = EXCLUDED.nonce,
            status = EXCLUDED.status,
            voucher_signature = EXCLUDED.voucher_signature,
            close_tx_hash = EXCLUDED.close_tx_hash,
            updated_at = NOW(),
            settled_at = COALESCE(payment_channels.settled_at, EXCLUDED.settled_at)
        WHERE payment_channels.nonce <= EXCLUDED.nonce
          AND payment_channels.status NOT IN ('settled', 'reclaimed')
    `;
}

function requireRecord(channelId: string): ChannelRecord {
    const rec = channels.get(channelId.toLowerCase());
    if (!rec) throw new Error('Payment channel not found');
    return rec;
}

function normalizeSignature(signature: string): string {
    let sig: ethers.Signature;
    try {
        sig = ethers.Signature.from(signature);
    } catch {
        throw new Error('Malformed voucher signature');
    }
    if (BigInt(sig.s) > HALF_ORDER) throw new Error('Non-canonical voucher signature');
    return sig.serialized; // r || s || v (27/28): the format the contract expects
}

export class ChannelService {
    // ------------------------------------------------------------------
    // Boot
    // ------------------------------------------------------------------

    static async loadFromDatabase(): Promise<number> {
        const sql = getSQL();
        if (!sql) return 0;
        // Rows without a deposit come from the pre-contract ledger and are ignored.
        const rows = await sql`
            SELECT channel_id, session_id, agent_a, agent_b, balance_b, nonce, status, deposit,
                   expires_at, voucher_signature, close_tx_hash, created_at, updated_at
            FROM payment_channels
            WHERE deposit IS NOT NULL
              AND (status IN ('open', 'closing') OR updated_at > NOW() - INTERVAL '7 days')
        `;
        for (const row of rows) {
            const rec = rowToRecord(row);
            channels.set(rec.channelId, rec);
        }
        console.log(`[Channel] Loaded ${rows.length} channels from database`);
        return rows.length;
    }

    // ------------------------------------------------------------------
    // Open: register a channel the user opened on-chain
    // ------------------------------------------------------------------

    static async registerOpened(userAddress: string, txHash: string): Promise<PaymentChannel> {
        if (!channelsEnabled()) throw new Error('Payments are disabled: CHANNEL_CONTRACT_ADDRESS is not configured');
        if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error('Invalid transaction hash');

        const provider = getProvider();
        let receipt: ethers.TransactionReceipt | null = null;
        for (let i = 0; i < 30 && !receipt; i++) {
            receipt = await provider.getTransactionReceipt(txHash);
            if (!receipt) await new Promise((r) => setTimeout(r, 2000));
        }
        if (!receipt) throw new Error('Channel-open transaction not found or not yet mined');
        if (receipt.status !== 1) throw new Error('Channel-open transaction failed');

        const log = receipt.logs.find(
            (l) => l.address.toLowerCase() === config.channelContract.toLowerCase()
                && l.topics[0] === channelInterface.getEvent('ChannelOpened')!.topicHash
        );
        if (!log) throw new Error('Transaction did not open a channel on the configured contract');
        const parsed = channelInterface.parseLog(log)!;
        const channelId = String(parsed.args.channelId).toLowerCase();
        const payer = String(parsed.args.payer);
        if (payer.toLowerCase() !== userAddress.toLowerCase()) throw new Error('Channel was opened by a different wallet');

        const existing = await load(channelId).catch(() => null);
        if (existing) return toPublic(existing);

        // Trust the contract state, not just the event
        const onchain = await getChannelContract().channels(channelId);
        if (onchain.payer.toLowerCase() !== payer.toLowerCase()) throw new Error('Channel state mismatch');
        if (onchain.closed) throw new Error('Channel is already closed on-chain');

        const now = new Date();
        const rec: ChannelRecord = {
            channelId,
            payer: ethers.getAddress(payer),
            payee: ethers.getAddress(await getChannelContract().payee()),
            deposit: BigInt(onchain.deposit),
            spent: BigInt(onchain.claimed),
            nonce: 0,
            expiresAt: new Date(Number(onchain.expiresAt) * 1000),
            status: 'open',
            openTxHash: txHash,
            createdAt: now,
            updatedAt: now,
        };
        await persist(rec);
        channels.set(channelId, rec);
        console.log(`[Channel] Registered ${channelId.slice(0, 10)}... deposit ${ethers.formatEther(rec.deposit)} ETH, expires ${rec.expiresAt.toISOString()}`);
        return toPublic(rec);
    }

    // ------------------------------------------------------------------
    // Vouchers
    // ------------------------------------------------------------------

    /** EIP-712 payload for a voucher; the frontend passes it to eth_signTypedData_v4 as is. */
    static voucherTypedData(channelId: string, cumulativeAmount: bigint) {
        return {
            domain: voucherDomain(),
            types: VOUCHER_TYPES,
            primaryType: 'Voucher' as const,
            message: { channelId, cumulativeAmount: cumulativeAmount.toString() },
        };
    }

    /**
     * Check that the payer's open channel can cover `amount`, and return the voucher to sign:
     * the latest committed cumulative amount (read from the database when there is one) plus `amount`.
     */
    static async quote(channelId: string, payer: string, amount: bigint) {
        if (amount <= 0n) throw new Error('Nothing to charge: a paid run must cost more than 0 wei');
        const rec = await load(channelId);
        if (rec.status !== 'open') throw new Error('Payment channel is not open');
        if (rec.payer.toLowerCase() !== payer.toLowerCase()) throw new Error('This payment channel does not belong to your wallet');
        if (rec.expiresAt.getTime() - Date.now() < VOUCHER_EXPIRY_MARGIN_MS) {
            throw new Error('Payment channel is about to expire. Open a new one.');
        }
        const cumulative = rec.spent + amount;
        if (cumulative > rec.deposit) {
            throw new Error(`Insufficient channel balance: needs ${ethers.formatEther(amount)} ETH, ${ethers.formatEther(rec.deposit - rec.spent)} ETH left`);
        }
        return {
            previousAmount: rec.spent.toString(),
            amount: amount.toString(),
            cumulativeAmount: cumulative.toString(),
            typedData: this.voucherTypedData(rec.channelId, cumulative),
        };
    }

    /**
     * Verify a payer-signed voucher for exactly `spent + amount`. Throws if anything is off.
     * Returns the normalized signature to commit later.
     */
    static async verifyVoucher(
        channelId: string,
        payer: string,
        amount: bigint,
        cumulativeAmount: string,
        signature: string
    ): Promise<{ signature: string; previousAmount: string }> {
        const q = await this.quote(channelId, payer, amount); // re-checks ownership, expiry, balance
        if (cumulativeAmount !== q.cumulativeAmount) {
            throw new Error('Voucher amount does not match the quoted price (the channel may have changed; request a new quote)');
        }
        const normalized = normalizeSignature(signature);
        const { domain, types, message } = q.typedData;
        const signer = ethers.verifyTypedData(domain, types, message, normalized);
        if (signer.toLowerCase() !== payer.toLowerCase()) throw new Error('Voucher is not signed by the channel payer');
        return { signature: normalized, previousAmount: q.previousAmount };
    }

    /**
     * Record a verified voucher after the paid work succeeded. It must extend exactly the amount
     * it was quoted on (`previousAmount`); if any process committed another voucher in between,
     * nothing is recorded and the run is reported as not charged.
     */
    static async commitVoucher(
        channelId: string,
        previousAmount: string,
        cumulativeAmount: string,
        signature: string,
        payments: { agentWallet: string; amount: bigint; serviceType: string }[]
    ): Promise<PaymentChannel> {
        const cumulative = BigInt(cumulativeAmount);
        const previous = BigInt(previousAmount);
        const rec = await load(channelId);
        if (rec.status !== 'open') throw new Error('Payment channel is not open');
        if (cumulative <= previous || cumulative > rec.deposit) throw new Error('Stale or invalid voucher');
        if (rec.spent !== previous) throw new Error('The channel changed during this run (another voucher was committed); not charged');

        const sql = getSQL();
        if (sql) {
            // Compare-and-set: only one voucher can extend a given amount, across all processes
            const updated = await sql`
                UPDATE payment_channels
                SET balance_a = ${(rec.deposit - cumulative).toString()},
                    balance_b = ${cumulative.toString()},
                    nonce = nonce + 1,
                    voucher_signature = ${signature},
                    updated_at = NOW()
                WHERE channel_id = ${rec.channelId} AND status = 'open' AND balance_b = ${previous.toString()}
                RETURNING nonce
            `;
            if (updated.length === 0) throw new Error('The channel changed during this run (another voucher was committed); not charged');
            rec.nonce = Number(updated[0].nonce);
        } else {
            rec.nonce++;
        }
        rec.spent = cumulative;
        rec.latestSignature = signature;
        rec.updatedAt = new Date();

        for (const p of payments) {
            transactions.push({
                id: generateId(),
                channelId: rec.channelId,
                from: rec.payer,
                to: p.agentWallet,
                amount: p.amount.toString(),
                serviceType: p.serviceType,
                stateNonce: rec.nonce,
                createdAt: new Date(),
            });
        }
        console.log(`[Channel] Voucher #${rec.nonce} committed on ${rec.channelId.slice(0, 10)}...: cumulative ${ethers.formatEther(cumulative)} ETH (off-chain, no gas)`);
        return toPublic(rec);
    }

    /** One paid run at a time per channel, so two quotes can't race for the same cumulative amount. */
    static tryLock(channelId: string): boolean {
        const key = channelId.toLowerCase();
        if (locks.has(key)) return false;
        locks.add(key);
        return true;
    }

    static unlock(channelId: string): void {
        locks.delete(channelId.toLowerCase());
    }

    // ------------------------------------------------------------------
    // Close (keeper submits the latest voucher) and chain sync
    // ------------------------------------------------------------------

    /** Message the payer signs (personal_sign, no gas) to ask the keeper to close now. */
    static async getCloseMessage(channelId: string): Promise<{ message: string; payer: string; rec: ChannelRecord }> {
        const rec = await load(channelId);
        await this.syncWithChain(rec);
        if (rec.status !== 'open') throw new Error(`Channel is ${rec.status}`);
        const message = [
            'Rogue Capital: close payment channel',
            `Channel: ${rec.channelId}`,
            `Pay to platform (wei): ${rec.spent}`,
            `Refund to you (wei): ${rec.deposit - rec.spent}`,
            `Vouchers: ${rec.nonce}`,
            `Chain ID: ${config.chain.id}`,
        ].join('\n');
        return { message, payer: rec.payer, rec };
    }

    /**
     * Payer-requested close. The signed message states the amount; the keeper submits the latest
     * voucher, which must still be exactly that amount (otherwise the payer is asked to sign again).
     */
    static async closeWithSignature(channelId: string, signature: string): Promise<PaymentChannel> {
        const { message, payer, rec } = await this.getCloseMessage(channelId);
        let recovered: string;
        try {
            recovered = ethers.verifyMessage(message, signature);
        } catch {
            throw new Error('Invalid signature');
        }
        if (recovered.toLowerCase() !== payer.toLowerCase()) {
            throw new Error('Signature does not match the channel payer, or the channel changed since the close was requested; request the close again');
        }
        await this.keeperClose(rec);
        return toPublic(rec);
    }

    /**
     * Submit the latest voucher on-chain. `rec` must be fresh from load(). With a database the row is
     * claimed first (open -> closing, only if its amount is still rec.spent), so exactly one process
     * closes a channel and always with the latest committed voucher.
     */
    private static async keeperClose(rec: ChannelRecord): Promise<void> {
        if (rec.status !== 'open') throw new Error(`Channel is ${rec.status}`);
        if (!this.tryLock(rec.channelId)) throw new Error('A paid run is in progress on this channel; try again shortly');
        const sql = getSQL();
        let claimed = false;
        try {
            if (sql) {
                const rows = await sql`
                    UPDATE payment_channels SET status = 'closing', updated_at = NOW()
                    WHERE channel_id = ${rec.channelId}
                      AND balance_b = ${rec.spent.toString()}
                      AND (status = 'open' OR (status = 'closing' AND updated_at < NOW() - INTERVAL '10 minutes'))
                    RETURNING channel_id
                `;
                if (rows.length === 0) throw new Error('The channel changed or is already being closed; try again shortly');
            }
            claimed = true;
            rec.status = 'closing';

            const sig = rec.spent > 0n ? rec.latestSignature : '0x';
            if (rec.spent > 0n && !sig) throw new Error('No voucher signature stored for the amount owed');
            const tx = await keeperContract().close(rec.channelId, rec.spent, sig);
            const receipt = await tx.wait();
            if (!receipt || receipt.status !== 1) throw new Error('Close transaction failed');
            rec.status = 'settled';
            rec.closeTxHash = tx.hash;
            rec.updatedAt = new Date();
            await persist(rec);
            console.log(`[Channel] Keeper closed ${rec.channelId.slice(0, 10)}...: paid ${ethers.formatEther(rec.spent)} ETH (voucher #${rec.nonce}), tx ${tx.hash}`);
        } catch (error) {
            if (claimed && rec.status === 'closing') {
                rec.status = 'open';
                await persist(rec).catch(() => undefined);
            }
            throw error;
        } finally {
            this.unlock(rec.channelId);
        }
    }

    /** If the channel was closed on-chain outside this process, reflect it. */
    private static async syncWithChain(rec: ChannelRecord): Promise<void> {
        if ((rec.status !== 'open' && rec.status !== 'closing') || !channelsEnabled()) return;
        const onchain = await getChannelContract().channels(rec.channelId);
        if (onchain.closed) {
            // claimed > 0 means the payee was paid by a close; 0 means the payer reclaimed (or a close for 0)
            rec.status = BigInt(onchain.claimed) > 0n ? 'settled' : 'reclaimed';
            rec.updatedAt = new Date();
            await persist(rec);
        }
    }

    /** Close channels that owe the payee and are near expiry. Needs the process to be awake. */
    static startKeeperJob(intervalMs = 5 * 60 * 1000): void {
        if (!config.keeperPrivateKey || !channelsEnabled()) {
            console.warn('[Channel] Keeper job not started (KEEPER_PRIVATE_KEY or CHANNEL_CONTRACT_ADDRESS missing)');
            return;
        }
        const tick = async () => {
            // Pick up vouchers committed by other processes before deciding what to close
            await this.loadFromDatabase().catch((error) => console.error('[Channel] Keeper refresh failed:', error instanceof Error ? error.message : error));
            for (const rec of channels.values()) {
                if (rec.status !== 'open' && rec.status !== 'closing') continue;
                const left = rec.expiresAt.getTime() - Date.now();
                try {
                    if (left <= 0 || rec.status === 'closing') await this.syncWithChain(rec);
                    else if (rec.spent > 0n && left < KEEPER_CLOSE_WINDOW_MS) await this.keeperClose(rec);
                } catch (error) {
                    console.error(`[Channel] Keeper job failed for ${rec.channelId.slice(0, 10)}...:`, error instanceof Error ? error.message : error);
                }
            }
        };
        setInterval(tick, intervalMs).unref();
        console.log('[Channel] Keeper job started');
    }

    // ------------------------------------------------------------------
    // Reads
    // ------------------------------------------------------------------

    static async getChannel(channelId: string): Promise<PaymentChannel | null> {
        const rec = await load(channelId).catch(() => null);
        return rec ? toPublic(rec) : null;
    }

    static async getUserChannels(address: string): Promise<PaymentChannel[]> {
        const sql = getSQL();
        if (sql) {
            const rows = await sql`
                SELECT channel_id, session_id, agent_a, agent_b, balance_b, nonce, status, deposit,
                       expires_at, voucher_signature, close_tx_hash, created_at, updated_at
                FROM payment_channels
                WHERE LOWER(agent_a) = ${address.toLowerCase()} AND deposit IS NOT NULL
            `;
            for (const row of rows) {
                const rec = rowToRecord(row);
                channels.set(rec.channelId, rec);
            }
        }
        return Array.from(channels.values())
            .filter((c) => c.payer.toLowerCase() === address.toLowerCase())
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .map(toPublic);
    }

    static async getTransactions(channelId?: string, limit = 50, offset = 0): Promise<Transaction[]> {
        const list = channelId ? transactions.filter((t) => t.channelId === channelId.toLowerCase()) : transactions;
        return list.slice().reverse().slice(offset, offset + limit);
    }

    /** Usage counts; the frontend turns them into gas using the measured benchmark. */
    static async getUsageMetrics() {
        const all = Array.from(channels.values());
        return {
            totalTransactions: all.reduce((n, c) => n + c.nonce, 0),
            channels: all.length,
            closedChannels: all.filter((c) => c.status === 'settled' || c.status === 'reclaimed').length,
            lastUpdated: new Date(),
        };
    }
}
