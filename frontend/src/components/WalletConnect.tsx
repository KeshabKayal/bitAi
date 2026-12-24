import { Wallet, Copy, Check, RefreshCw, ExternalLink, AlertCircle, Loader2, Plus, ArrowUpRight } from 'lucide-react';
import type { WalletState } from '../types';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { useState } from 'react';
import { PaymentChannelCard } from './PaymentChannelCard';
import { closeChannel, formatWei, openChannel, reclaimChannel } from '../services/channel';
import { toast } from 'react-hot-toast';

interface Props {
    wallet: WalletState;
    connectWallet: () => void;
    disconnectWallet: () => void;
    refreshBalance: () => void;
}

// Deposit for a new channel: 0.001 ETH (testnet), enough for dozens of tasks at list prices
const CHANNEL_DEPOSIT_WEI = 1_000_000_000_000_000n;

export function WalletConnect({ wallet, connectWallet, disconnectWallet, refreshBalance }: Props) {
    const [copied, setCopied] = useState(false);
    const [openingChannel, setOpeningChannel] = useState(false);
    const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
    const isMetaMaskInstalled = typeof window !== 'undefined' && Boolean(window.ethereum?.isMetaMask);

    const copyAddress = () => {
        if (wallet.address) {
            navigator.clipboard.writeText(wallet.address);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
            toast.success('Address copied to clipboard');
        }
    };

    const formatAddress = (address: string | null) => {
        if (!address) return '';
        return `${address.slice(0, 6)}...${address.slice(-4)}`;
    };

    const errorText = (error: unknown, fallback: string) => {
        const e = error as { response?: { data?: { error?: string } }; shortMessage?: string; message?: string; code?: number };
        if (e.code === 4001) return 'Request rejected in wallet';
        return e.response?.data?.error || e.shortMessage || e.message || fallback;
    };

    // One on-chain transaction: deposit into the PaymentChannel contract
    const handleOpenChannel = async () => {
        if (!wallet.address) return;
        setOpeningChannel(true);
        try {
            await openChannel(wallet.address, CHANNEL_DEPOSIT_WEI, () => {
                toast('Confirm the deposit in your wallet. This is the only transaction until you close.', { icon: '\u23f3' });
            });
            toast.success('Channel opened');
            refreshBalance();
        } catch (error) {
            console.error('Failed to open channel:', error);
            toast.error(`Failed to open channel: ${errorText(error, 'unknown error')}`);
        } finally {
            setOpeningChannel(false);
        }
    };

    // Gas-free close request; the keeper submits your latest voucher on-chain
    const handleSettleChannel = async (channelId: string) => {
        if (!wallet.address || !window.ethereum) {
            toast.error('Connect your wallet to close the channel.');
            return;
        }
        try {
            toast('Sign the close request in your wallet (no gas).', { icon: '\u270d\ufe0f' });
            await closeChannel(wallet.address, channelId);
            toast.success('Channel closed on-chain: latest voucher paid, the rest refunded');
            refreshBalance();
        } catch (error: unknown) {
            console.error('Close failed:', error);
            toast.error(`Close failed: ${errorText(error, 'unknown error')}`);
        }
    };

    // After expiry the user reclaims directly from the contract, without the backend
    const handleReclaim = async (channelId: string) => {
        if (!wallet.address) return;
        try {
            await reclaimChannel(wallet.address, channelId);
            toast.success('Unspent deposit reclaimed');
            refreshBalance();
        } catch (error: unknown) {
            console.error('Reclaim failed:', error);
            toast.error(`Reclaim failed: ${errorText(error, 'unknown error')}`);
        }
    };

    // Not connected state
    if (!wallet.address) {
        return (
            <div className="space-y-6 py-4">
                <Card className="border-0 shadow-none bg-transparent">
                    <CardHeader className="text-center px-0">
                        <div className="mx-auto w-16 h-16 bg-gradient-to-br from-yellow-500 to-orange-600 rounded-full flex items-center justify-center mb-4">
                            <Wallet className="w-8 h-8 text-white" />
                        </div>
                        <CardTitle>
                            {!isMetaMaskInstalled ? 'MetaMask Not Detected' : 'Connect Wallet'}
                        </CardTitle>
                        <CardDescription>
                            {!isMetaMaskInstalled
                                ? 'Please install MetaMask to continue'
                                : 'Connect to Base Sepolia testnet'
                            }
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4 px-0">
                        {wallet.error && (
                            <div className="flex items-start gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-sm">
                                <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                                <span>{wallet.error}</span>
                            </div>
                        )}

                        {!isMetaMaskInstalled ? (
                            <Button
                                className="w-full"
                                size="lg"
                                asChild
                            >
                                <a
                                    href="https://metamask.io/download/"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    Install MetaMask
                                    <ExternalLink className="w-4 h-4 ml-2" />
                                </a>
                            </Button>
                        ) : (
                            <>
                                <div className="text-xs text-center text-gray-500">
                                    Network will be added automatically if not configured
                                </div>
                                <Button
                                    className="w-full"
                                    size="lg"
                                    onClick={connectWallet}
                                    disabled={wallet.isConnecting}
                                >
                                    {wallet.isConnecting ? (
                                        <>
                                            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                            Connecting...
                                        </>
                                    ) : (
                                        <>
                                            <Wallet className="w-4 h-4 mr-2" />
                                            Connect Wallet
                                        </>
                                    )}
                                </Button>
                            </>
                        )}
                    </CardContent>
                </Card>
            </div>
        );
    }

    // Connected state
    return (
        <div className="space-y-6 py-4">
            {/* Wallet Info Card */}
            <Card className="border-0 shadow-none bg-transparent">
                <CardHeader className="px-0 pt-0">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-3">
                            <div className="w-12 h-12 bg-gradient-to-br from-yellow-500 to-orange-600 rounded-full flex items-center justify-center">
                                <Wallet className="w-6 h-6 text-white" />
                            </div>
                            <div>
                                <div className="flex items-center gap-2">
                                    <CardTitle className="text-base">Connected Wallet</CardTitle>
                                    {wallet.network && (
                                        <Badge variant="secondary" className="text-xs">
                                            {wallet.network}
                                        </Badge>
                                    )}
                                </div>
                                <div className="flex items-center gap-2 mt-1">
                                    <code className="text-sm font-mono text-gray-400">
                                        {formatAddress(wallet.address)}
                                    </code>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={copyAddress}
                                        className="h-6 w-6 p-0"
                                    >
                                        {copied ? (
                                            <Check className="w-3 h-3 text-green-500" />
                                        ) : (
                                            <Copy className="w-3 h-3" />
                                        )}
                                    </Button>
                                </div>
                            </div>
                        </div>
                        <Button
                            variant="destructive"
                            size="sm"
                            onClick={disconnectWallet}
                        >
                            Disconnect
                        </Button>
                    </div>
                </CardHeader>
                <CardContent className="space-y-4 px-0">
                    {/* Balance */}
                    <div className="bg-gray-800/50 rounded-lg p-4">
                        <div className="text-sm text-gray-400 mb-1">ETH Balance{wallet.network ? ` (${wallet.network})` : ''}</div>
                        <div className="text-2xl font-bold text-blue-400">
                            {parseFloat(wallet.ethBalance).toFixed(4)} ETH
                        </div>
                    </div>

                    <Button
                        variant="outline"
                        className="w-full"
                        onClick={refreshBalance}
                        disabled={wallet.isRefreshing}
                    >
                        {wallet.isRefreshing ? (
                            <>
                                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                refreshing...
                            </>
                        ) : (
                            <>
                                <RefreshCw className="w-4 h-4 mr-2" />
                                Refresh Balance
                            </>
                        )}
                    </Button>
                </CardContent>
            </Card>

            {/* Channels Card */}
            <Card>
                <CardHeader>
                    <div className="flex items-center justify-between">
                        <div>
                            <CardTitle>Payment Channels</CardTitle>
                            <CardDescription>
                                Active payment channels for agent workflows
                            </CardDescription>
                        </div>
                        <Button
                            size="sm"
                            onClick={handleOpenChannel}
                            disabled={openingChannel}
                            className="bg-gradient-to-r from-yellow-500 to-orange-500 hover:from-yellow-600 hover:to-orange-600 text-black font-semibold"
                        >
                            {openingChannel ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                                <>
                                    <Plus className="w-4 h-4 mr-1" />
                                    Open Channel
                                </>
                            )}
                        </Button>
                    </div>
                </CardHeader>
                <CardContent>
                    {wallet.channels.length === 0 ? (
                        <div className="text-center py-8 text-gray-400 border-2 border-dashed border-gray-700 rounded-lg">
                            <Wallet className="w-10 h-10 mx-auto mb-3 opacity-50" />
                            <p className="font-medium">No active channels</p>
                            <p className="text-sm mt-2">Open a channel to start payments with agents</p>
                        </div>
                    ) : (
                        <div className="space-y-4">
                            {wallet.channels.map((channel) => (
                                <div key={channel.channelId}>
                                    {selectedChannel === channel.channelId ? (
                                        <PaymentChannelCard
                                            channelId={channel.channelId}
                                            onSettle={() => handleSettleChannel(channel.channelId)}
                                            onReclaim={() => handleReclaim(channel.channelId)}
                                            showTransactions={true}
                                        />
                                    ) : (
                                        <div
                                            className="flex items-center justify-between p-4 bg-gray-800/30 rounded-lg border border-gray-700/50 hover:border-amber-500/30 cursor-pointer transition-colors"
                                            onClick={() => setSelectedChannel(channel.channelId)}
                                        >
                                            <div>
                                                <div className="font-medium flex items-center gap-2">
                                                    Channel
                                                    <code className="text-xs text-gray-400">
                                                        {channel.channelId.slice(0, 12)}...
                                                    </code>
                                                </div>
                                                <div className="text-sm text-gray-400 mt-1">
                                                    Partner: {formatAddress(channel.partnerAddress)}
                                                </div>
                                            </div>
                                            <div className="text-right flex items-center gap-3">
                                                <div>
                                                    <div className="text-blue-400 font-semibold">
                                                        {formatWei(channel.balance, 4)} ETH left
                                                    </div>
                                                    <Badge
                                                        variant={channel.status === 'open' ? 'default' : 'secondary'}
                                                        className="text-xs mt-1"
                                                    >
                                                        {channel.status}
                                                    </Badge>
                                                </div>
                                                <ArrowUpRight className="w-4 h-4 text-gray-500" />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>
        </div>
    );
}
