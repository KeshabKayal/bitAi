import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Flame, Zap, Info } from 'lucide-react';
import { api } from '../services/api';
import benchmark from '../data/benchmark.json';
import type { UsageMetrics } from '../types';

/**
 * Gas comparison from backend/scripts/benchmark.ts: gasUsed from real transaction receipts
 * for N task payments sent (a) as individual transfers and (b) through one channel.
 */
export function GasSavings() {
  const [usage, setUsage] = useState<UsageMetrics | null>(null);

  useEffect(() => {
    const load = () => api.getSavings().then((r) => setUsage(r.data.data)).catch(() => undefined);
    load();
    const interval = setInterval(load, 10_000);
    return () => clearInterval(interval);
  }, []);

  const n = benchmark.n;
  const direct = Number(benchmark.individualTransfers.gasUsed);
  const channel = Number(benchmark.channel.gasUsed);
  const widthPct = Math.max(2, (channel / direct) * 100);

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="glass rounded-2xl p-6 space-y-5"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold flex items-center gap-2">
            <Zap className="w-5 h-5 text-yellow-400" />
            Gas for {n} task payments (measured)
          </h3>
          <p className="text-sm text-gray-400 mt-1">
            From transaction receipts on {benchmark.network}, {benchmark.date.slice(0, 10)}.
          </p>
        </div>
        <div className="text-right">
          <div className="text-3xl font-bold text-emerald-400">{benchmark.gasReductionPercent}%</div>
          <div className="text-xs text-gray-400 uppercase tracking-wider">less gas</div>
        </div>
      </div>

      <div className="space-y-3">
        <div>
          <div className="flex justify-between text-sm mb-1">
            <span className="text-gray-300">{benchmark.individualTransfers.transactions} individual transfers</span>
            <span className="text-red-300 font-mono">{direct.toLocaleString()} gas</span>
          </div>
          <div className="h-3 rounded-full bg-red-500/70" />
        </div>
        <div>
          <div className="flex justify-between text-sm mb-1">
            <span className="text-gray-300">1 channel: open + {n} signed vouchers + close</span>
            <span className="text-emerald-300 font-mono">{channel.toLocaleString()} gas</span>
          </div>
          <div className="h-3 rounded-full bg-gray-800">
            <div className="h-3 rounded-full bg-emerald-500" style={{ width: `${widthPct}%` }} />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3 text-center">
        <div className="glass rounded-xl p-3">
          <div className="text-xl font-bold text-white">{benchmark.channel.transactions}</div>
          <div className="text-xs text-gray-400">on-chain txs (vs {benchmark.individualTransfers.transactions})</div>
        </div>
        <div className="glass rounded-xl p-3">
          <div className="text-xl font-bold text-white">{benchmark.breakEvenPayments}</div>
          <div className="text-xs text-gray-400">payments to break even</div>
        </div>
        <div className="glass rounded-xl p-3">
          <div className="text-xl font-bold text-white flex items-center justify-center gap-1">
            <Flame className="w-4 h-4 text-orange-400" />
            {usage ? usage.totalTransactions : '–'}
          </div>
          <div className="text-xs text-gray-400">vouchers signed on this server</div>
        </div>
      </div>

      <p className="text-xs text-gray-500 flex gap-2">
        <Info className="w-4 h-4 flex-shrink-0" />
        Gas units are the stable comparison. The baseline is the cheapest possible payment (a plain ETH
        transfer). On Base, each transaction also pays an L1 data fee that varies with Ethereum gas prices,
        so any ETH or dollar figure is an estimate.
      </p>
    </motion.div>
  );
}
