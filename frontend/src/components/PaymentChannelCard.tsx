import { useState, useEffect, useCallback } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Loader2, ArrowUpRight, RefreshCw, CheckCircle, XCircle, Clock, Undo2, ExternalLink } from 'lucide-react';
import { api } from '../services/api';
import { explorerTx, formatWei, getPlatformConfig } from '../services/channel';
import benchmark from '../data/benchmark.json';
import type { PaymentChannel, PlatformConfig, Transaction } from '../types';

interface Props {
    channelId: string;
    onSettle?: () => Promise<void> | void;
    onReclaim?: () => Promise<void> | void;
    showTransactions?: boolean;
}

interface CardState {
    channel: PaymentChannel | null;
    transactions: Transaction[];
    loading: boolean;
    error: string | null;
}

// Measured by backend/scripts/benchmark.ts (gas units from receipts)
const TRANSFER_GAS = Number(benchmark.individualTransfers.gasPerPayment);
const CHANNEL_GAS = Number(benchmark.channel.gasUsed);

export function PaymentChannelCard({ channelId, onSettle, onReclaim, showTransactions = true }: Props) {
    const [state, setState] = useState<CardState>({ channel: null, transactions: [], loading: true, error: null });
    const [busy, setBusy] = useState(false);
    const [cfg, setCfg] = useState<PlatformConfig | null>(null);

    useEffect(() => {
        getPlatformConfig().then(setCfg).catch(() => setCfg(null));
    }, []);

    const fetchChannel = useCallback(async () => {
        try {
            setState(prev => ({ ...prev, loading: true, error: null }));
            const [channelRes, txRes] = await Promise.all([
                api.getChannel(channelId),
                showTransactions ? api.getChannelTransactions(channelId) : Promise.resolve(null),
            ]);
            setState({
                channel: channelRes.data.data,
                transactions: txRes?.data?.data?.transactions || [],
                loading: false,
                error: null,
            });
        } catch (error: unknown) {
            const status = (error as { response?: { status?: number } }).response?.status;
            setState(prev => ({
                ...prev,
                loading: false,
                error: status === 404 ? 'Channel not found on this server' : 'Failed to load channel',
            }));
        }
    }, [channelId, showTransactions]);

    useEffect(() => {
        fetchChannel();
        const interval = setInterval(fetchChannel, 5000);
        return () => clearInterval(interval);
    }, [fetchChannel]);

    const run = async (action?: () => Promise<void> | void) => {
        if (!action) return;
        setBusy(true);
        try {
            await action();
            await fetchChannel();
        } finally {
            setBusy(false);
        }
    };

    const getStatusBadge = (status: string) => {
        switch (status) {
            case 'open':
                return <Badge className="bg-green-500/20 text-green-400 border-green-500/30">Open</Badge>;
            case 'closing':
                return <Badge className="bg-yellow-500/20 text-yellow-400 border-yellow-500/30">Closing...</Badge>;
            case 'settled':
                return <Badge className="bg-blue-500/20 text-blue-400 border-blue-500/30">Closed</Badge>;
            case 'reclaimed':
                return <Badge className="bg-gray-500/20 text-gray-300 border-gray-500/30">Reclaimed</Badge>;
            default:
                return <Badge variant="secondary">{status}</Badge>;
        }
    };

    if (state.loading && !state.channel) {
        return (
            <Card className="bg-gray-900/50 border-gray-700">
                <CardContent className="flex items-center justify-center py-8">
                    <Loader2 className="w-6 h-6 animate-spin text-amber-400" />
                    <span className="ml-2 text-gray-400">Loading channel...</span>
                </CardContent>
            </Card>
        );
    }

    if (state.error) {
        return (
            <Card className="bg-gray-900/50 border-red-500/30">
                <CardContent className="flex items-center justify-center py-8">
                    <XCircle className="w-6 h-6 text-red-400" />
                    <span className="ml-2 text-red-400">{state.error}</span>
                </CardContent>
            </Card>
        );
    }

    const { channel, transactions } = state;
    const expired = channel ? new Date(channel.expiresAt).getTime() <= Date.now() : false;
    const payments = channel?.nonce ?? 0;
    const closeLink = channel?.settleTxHash ? explorerTx(cfg, channel.settleTxHash) : null;

    return (
        <Card className="bg-gray-900/50 border-gray-700">
            <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                    <div>
                        <CardTitle className="text-lg text-white flex items-center gap-2">
                            Payment Channel
                            {getStatusBadge(channel?.status || 'unknown')}
                        </CardTitle>
                        <CardDescription className="text-gray-400 text-sm font-mono mt-1">
                            {channelId.slice(0, 20)}...
                        </CardDescription>
                    </div>
                    <Button variant="ghost" size="icon" onClick={fetchChannel} disabled={state.loading}>
                        <RefreshCw className={`w-4 h-4 ${state.loading ? 'animate-spin' : ''}`} />
                    </Button>
                </div>
            </CardHeader>

            <CardContent className="space-y-4">
                {channel && (
                    <div className="grid grid-cols-3 gap-3">
                        <div className="bg-gray-800/50 rounded-lg p-3">
                            <div className="text-xs text-gray-500 mb-1">Deposit</div>
                            <div className="text-sm font-semibold text-white">{formatWei(channel.deposit)} ETH</div>
                        </div>
                        <div className="bg-gray-800/50 rounded-lg p-3">
                            <div className="text-xs text-gray-500 mb-1">Spent (signed)</div>
                            <div className="text-sm font-semibold text-amber-400">{formatWei(channel.balanceB)} ETH</div>
                        </div>
                        <div className="bg-gray-800/50 rounded-lg p-3">
                            <div className="text-xs text-gray-500 mb-1">Refundable</div>
                            <div className="text-sm font-semibold text-white">{formatWei(channel.balanceA)} ETH</div>
                        </div>
                    </div>
                )}

                {channel && (
                    <div className="space-y-1 text-sm">
                        <div className="flex items-center justify-between">
                            <span className="text-gray-400">Vouchers signed</span>
                            <span className="text-white font-medium">{payments}</span>
                        </div>
                        <div className="flex items-center justify-between">
                            <span className="text-gray-400">{expired ? 'Expired' : 'Expires'}</span>
                            <span className={expired ? 'text-red-400' : 'text-gray-300'}>{new Date(channel.expiresAt).toLocaleString()}</span>
                        </div>
                    </div>
                )}

                {showTransactions && transactions.length > 0 && (
                    <div className="space-y-2">
                        <div className="text-sm text-gray-400">Recent payments</div>
                        <div className="space-y-1 max-h-32 overflow-y-auto">
                            {transactions.slice(0, 5).map((tx) => (
                                <div key={tx.id} className="flex items-center justify-between text-xs bg-gray-800/30 rounded px-2 py-1.5">
                                    <div className="flex items-center gap-2">
                                        <CheckCircle className="w-3 h-3 text-green-400" />
                                        <span className="text-gray-300">
                                            {(tx.serviceType || 'task').replace('_', ' ')}
                                            <ArrowUpRight className="w-3 h-3 inline mx-1" />
                                            <span className="font-mono">{tx.to.slice(0, 6)}...</span>
                                        </span>
                                    </div>
                                    <span className="text-amber-400 font-medium">{formatWei(tx.amount)} ETH</span>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* Measured gas comparison, not a dollar guess */}
                {channel && payments > 0 && (
                    <div className="bg-gradient-to-r from-green-500/10 to-emerald-500/10 border border-green-500/20 rounded-lg p-3 text-xs">
                        <div className="text-green-400 mb-1">On-chain cost of these {payments} payments (gas, measured)</div>
                        <div className="flex justify-between text-gray-300">
                            <span>As separate transfers</span>
                            <span>{(payments * TRANSFER_GAS).toLocaleString()} gas</span>
                        </div>
                        <div className="flex justify-between text-gray-300">
                            <span>This channel (open + close)</span>
                            <span>{CHANNEL_GAS.toLocaleString()} gas</span>
                        </div>
                        {payments < benchmark.breakEvenPayments && (
                            <div className="text-gray-500 mt-1">The channel costs less from {benchmark.breakEvenPayments} payments.</div>
                        )}
                    </div>
                )}

                {channel?.status === 'open' && !expired && onSettle && (
                    <Button
                        variant="outline"
                        className="w-full border-amber-500/30 hover:bg-amber-500/10"
                        onClick={() => run(onSettle)}
                        disabled={busy}
                    >
                        {busy ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Clock className="w-4 h-4 mr-2" />}
                        Sign &amp; Close Channel
                    </Button>
                )}

                {channel?.status === 'open' && expired && onReclaim && (
                    <div className="space-y-2">
                        <div className="text-xs text-gray-400">
                            The channel expired before it was closed. Reclaim sends you everything not covered by a voucher.
                        </div>
                        <Button
                            variant="outline"
                            className="w-full border-blue-500/30 hover:bg-blue-500/10"
                            onClick={() => run(onReclaim)}
                            disabled={busy}
                        >
                            {busy ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Undo2 className="w-4 h-4 mr-2" />}
                            Reclaim Deposit
                        </Button>
                    </div>
                )}

                {channel?.status === 'settled' && (
                    <div className="bg-blue-500/10 border border-blue-500/20 rounded-lg p-3">
                        <div className="flex items-center gap-2 text-blue-400 text-sm">
                            <CheckCircle className="w-4 h-4" />
                            <span>Closed on-chain: {formatWei(channel.balanceB)} ETH paid, {formatWei(channel.balanceA)} ETH refunded</span>
                        </div>
                        {channel.settleTxHash && (
                            <div className="text-xs text-gray-400 font-mono mt-1 flex items-center gap-1">
                                TX: {closeLink ? (
                                    <a href={closeLink} target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:underline inline-flex items-center gap-1">
                                        {channel.settleTxHash.slice(0, 20)}... <ExternalLink className="w-3 h-3" />
                                    </a>
                                ) : `${channel.settleTxHash.slice(0, 20)}...`}
                            </div>
                        )}
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
