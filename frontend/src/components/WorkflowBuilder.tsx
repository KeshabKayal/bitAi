import { useState, useEffect } from 'react';
import { DemoBadge } from './DemoBadge';
import { motion, AnimatePresence } from 'framer-motion';
import { IoFolderOpen } from 'react-icons/io5';
import { Workflow, X, Play, Loader2, Sparkles, CheckCircle2, AlertTriangle, Search, FileText, Globe, Palette, FileUp, Copy, Check } from 'lucide-react';
import type { WorkflowStep, WorkflowResult, Agent } from '../types';
import type { WalletState } from '../types';
import { api } from '../services/api';
import { formatWei, runPaidWorkflow } from '../services/channel';
import { toast } from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';


const CopyButton = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      onClick={handleCopy}
      className="p-1.5 hover:bg-white/10 rounded-lg transition-colors"
      title="Copy to clipboard"
    >
      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-gray-400" />}
    </button>
  );
};

const SERVICE_CONFIGS = {
  scraper: { icon: Search, name: 'Web Scraper', gradient: 'from-blue-500 to-cyan-500', price: 0.02, placeholder: 'Enter URL to scrape...' },
  summarizer: { icon: FileText, name: 'Summarizer', gradient: 'from-yellow-500 to-amber-500', price: 0.03, placeholder: 'Enter text to summarize...' },
  translation: { icon: Globe, name: 'Translator', gradient: 'from-emerald-500 to-teal-500', price: 0.05, placeholder: 'Enter text to translate...' },
  image_gen: { icon: Palette, name: 'Image Generator', gradient: 'from-pink-500 to-rose-500', price: 0.05, placeholder: 'Describe the image...' },
  pdf_loader: { icon: FileUp, name: 'PDF Loader', gradient: 'from-amber-500 to-orange-500', price: 0.01, placeholder: 'PDF files will be auto-loaded...' },
};

type ServiceType = keyof typeof SERVICE_CONFIGS;

interface WorkflowBuilderProps {
  wallet: WalletState;
  refreshBalance: () => Promise<void>;
}

export function WorkflowBuilder({ wallet, refreshBalance }: Omit<WorkflowBuilderProps, 'onConnectWallet'>) {
  const [steps, setSteps] = useState<{ serviceType: ServiceType }[]>([]);
  const [inputText, setInputText] = useState('');
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<WorkflowResult | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getAgents()
      .then(res => {
        if (res.data.success) {
          setAgents(res.data.data);
        }
      })
      .catch(err => {
        console.error('Failed to load agents:', err);
        setError('Failed to load agents. Is the backend running?');
      });
  }, []);

  const addStep = (serviceType: ServiceType) => {
    setSteps([...steps, { serviceType }]);
    setResult(null);
    setError(null);
  };

  const removeStep = (index: number) => {
    setSteps(steps.filter((_, i) => i !== index));
  };

  const executeWorkflow = async () => {
    if (steps.length === 0) {
      setError('Add at least one step to the workflow!');
      return;
    }

    if (!inputText.trim()) {
      setError('Please enter some input text to process!');
      return;
    }

    if (agents.length === 0) {
      setError('No agents available. Please register agents first.');
      return;
    }

    // Check for wallet connection
    if (!wallet.address) {
      setError('Please connect your wallet first! Click the wallet icon in the header.');
      return;
    }

    // Check for an open, unexpired payment channel
    const openChannel = wallet.channels.find(ch => ch.status === 'open' && new Date(ch.expiresAt).getTime() > Date.now());
    if (!openChannel) {
      setError('No open payment channel! Please open a channel in the Wallet section before running workflows.');
      return;
    }

    setExecuting(true);
    setResult(null);
    setError(null);

    try {
      const workflowSteps: WorkflowStep[] = steps.map((step, index) => ({
        serviceType: step.serviceType,
        input: index === 0 ? { text: inputText, url: inputText, prompt: inputText } : undefined,
      }));



      // Quote -> check -> sign an EIP-712 voucher (no gas) -> run. The backend verifies the
      // voucher before any agent runs and only keeps it if the run succeeds.
      const workflowResult = await runPaidWorkflow(wallet.address, openChannel.channelId, workflowSteps, (quote) => {
        toast(`Sign a voucher for ${formatWei(quote.amount)} ETH in your wallet (no gas)`, { icon: '✍️' });
      });

      if (workflowResult.success) {
        setResult(workflowResult);
        refreshBalance();
      } else {
        setError(`${workflowResult.error || 'Workflow execution failed'} (not charged)`);
      }
    } catch (err: unknown) {
      console.error('Workflow failed:', err);
      const apiError = (err as { response?: { data?: { error?: string } } }).response?.data?.error;
      setError(apiError || (err instanceof Error ? err.message : 'Workflow execution failed'));
    } finally {
      setExecuting(false);
    }
  };

  const totalCost = steps.reduce((sum, step) => {
    return sum + SERVICE_CONFIGS[step.serviceType].price;
  }, 0);

  const getPlaceholder = () => {
    if (steps.length === 0) return 'Add a step first, then enter your input here...';
    return SERVICE_CONFIGS[steps[0].serviceType].placeholder;
  };

  return (
    <div className="max-w-6xl mx-auto space-y-8">
      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
      >
        <div className="flex items-center gap-3 mb-2">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-yellow-400 to-orange-500 flex items-center justify-center">
            <Workflow className="w-5 h-5 text-white" />
          </div>
          <h1 className="text-3xl font-bold gradient-text">Workflow Builder</h1>
        </div>
        <p className="text-gray-400 ml-13">
          Build multi-agent workflows and execute them with real payments
        </p>

      </motion.div>

      {/* Error Display */}
      <AnimatePresence>
        {error && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="glass rounded-xl p-4 border border-red-500/30 flex items-center gap-3"
          >
            <AlertTriangle className="w-5 h-5 text-red-400 flex-shrink-0" />
            <span className="text-red-400">{error}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Prompt Input */}
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1 }}
        className="glass rounded-2xl p-6 border border-amber-500/20"
      >
        <label className="block text-lg font-semibold text-white mb-3 flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-amber-400" />
          Enter Your Prompt
        </label>
        <textarea
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          placeholder={getPlaceholder()}
          className="w-full h-40 p-4 glass rounded-xl text-white text-lg placeholder-gray-500 focus:border-amber-500/50 focus:outline-none resize-none border border-white/10"
        />

      </motion.div>

      <div className="grid lg:grid-cols-2 gap-8">
        {/* Left: Service Palette */}
        <motion.div
          initial={{ opacity: 0, x: -20 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ delay: 0.2 }}
        >
          <h2 className="text-xl font-semibold mb-4 flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-yellow-500" />
            Available Services
          </h2>
          <div className="space-y-3">
            {Object.entries(SERVICE_CONFIGS).map(([key, config]) => (
              <motion.button
                key={key}
                whileHover={{ scale: 1.02, x: 4 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => addStep(key as ServiceType)}
                className="w-full glass rounded-xl p-4 hover-glow text-left flex items-center justify-between group"
              >
                <div className="flex items-center gap-4">
                  <div className={`w-12 h-12 rounded-xl bg-gradient-to-br ${config.gradient} flex items-center justify-center`}>
                    <config.icon className="w-6 h-6 text-white" />
                  </div>
                  <div>
                    <div className="font-semibold text-white">{config.name}</div>
                    <div className="text-sm text-gray-400">
                      ${config.price.toFixed(2)} per task
                    </div>
                  </div>
                </div>
                <span className="text-2xl text-gray-600 group-hover:text-yellow-400 transition-colors">+</span>
              </motion.button>
            ))}
          </div>
        </motion.div>

        {/* Right: Workflow Canvas */}
        <motion.div
          initial={{ opacity: 0, x: 20 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ delay: 0.2 }}
        >
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xl font-semibold flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-500" />
              Your Workflow
            </h2>
            {steps.length > 0 && (
              <Badge className="bg-amber-500/10 border-amber-500/30 text-amber-400">
                {steps.length} step{steps.length !== 1 ? 's' : ''} - ${totalCost.toFixed(2)} total
              </Badge>
            )}
          </div>

          {/* Workflow Steps */}
          <div className="glass rounded-2xl p-6 min-h-[200px]">
            {steps.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-gray-500 text-center py-8">
                <div className="w-16 h-16 rounded-2xl bg-white/5 flex items-center justify-center text-3xl mb-4">+</div>
                <p>Click a service on the left to add it</p>
              </div>
            ) : (
              <div className="space-y-3">
                <AnimatePresence>
                  {steps.map((step, index) => {
                    const config = SERVICE_CONFIGS[step.serviceType];
                    return (
                      <motion.div
                        key={index}
                        initial={{ opacity: 0, y: -20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, x: 100 }}
                        className="glass rounded-xl p-4 flex items-center justify-between"
                      >
                        <div className="flex items-center gap-3">
                          <div className={`w-10 h-10 rounded-lg bg-gradient-to-br ${config.gradient} flex items-center justify-center font-bold text-white`}>
                            {index + 1}
                          </div>
                          <div className={`w-8 h-8 rounded-lg bg-gradient-to-br ${config.gradient} flex items-center justify-center`}>
                            <config.icon className="w-4 h-4 text-white" />
                          </div>
                          <div>
                            <div className="font-semibold text-white">{config.name}</div>
                            <div className="text-sm text-gray-400">
                              ${config.price.toFixed(2)}
                            </div>
                          </div>
                        </div>
                        <button
                          onClick={() => removeStep(index)}
                          className="w-8 h-8 rounded-lg bg-red-500/10 hover:bg-red-500/20 flex items-center justify-center text-red-400 transition-colors"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>

                {steps.length > 1 && (
                  <div className="text-center text-gray-600 text-sm pt-2">
                    Output flows from step 1 → step {steps.length}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Execute Button */}
          {steps.length > 0 && (
            <Button
              onClick={executeWorkflow}
              disabled={executing || !inputText.trim()}
              className="w-full mt-6 h-14 bg-gradient-to-r from-yellow-400 via-amber-500 to-orange-500 hover:shadow-lg hover:shadow-amber-500/25 rounded-xl font-bold text-lg text-black disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              {executing ? (
                <span className="flex items-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin" />
                  Executing Workflow...
                </span>
              ) : (
                <span className="flex items-center gap-2">
                  <Play className="w-5 h-5 fill-current" />
                  Execute Workflow
                </span>
              )}
            </Button>
          )}
        </motion.div>
      </div>

      {/* Results */}
      <AnimatePresence>
        {result && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="glass rounded-2xl p-8 border border-emerald-500/20"
          >
            <h2 className="text-2xl font-bold mb-6 text-emerald-400 flex items-center gap-3">
              <CheckCircle2 className="w-7 h-7" />
              Workflow Complete!
            </h2>

            <div className="grid md:grid-cols-3 gap-6 mb-8">
              {[
                { label: 'Steps Executed', value: result.steps.length, color: 'from-blue-500 to-cyan-500' },
                { label: result.charged === false ? 'Cost (demo run, free)' : 'Cost (list price)', value: `$${result.totalCost.toFixed(4)}`, color: 'from-emerald-500 to-teal-500' },
                { label: 'Total Time', value: `${(result.totalDuration / 1000).toFixed(1)}s`, color: 'from-orange-500 to-red-500' },
              ].map((stat) => (
                <div key={stat.label} className="glass rounded-xl p-5 text-center">
                  <div className={`text-3xl font-bold bg-gradient-to-r ${stat.color} bg-clip-text text-transparent`}>
                    {stat.value}
                  </div>
                  <div className="text-sm text-gray-400 mt-1">{stat.label}</div>
                </div>
              ))}
            </div>

            {/* Step Results */}
            <div className="space-y-4">
              <h3 className="text-lg font-semibold">Step Details</h3>
              {result.steps.map((step, index) => (
                <div key={index} className="glass rounded-xl p-4">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-3">
                      {(() => {
                        const config = SERVICE_CONFIGS[step.serviceType as ServiceType];
                        const IconComponent = config?.icon;
                        return IconComponent ? (
                          <div className={`w-10 h-10 rounded-lg bg-gradient-to-br ${config.gradient} flex items-center justify-center`}>
                            <IconComponent className="w-5 h-5 text-white" />
                          </div>
                        ) : (
                          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-gray-500 to-gray-600 flex items-center justify-center text-white">?</div>
                        );
                      })()}
                      <div>
                        <div className="font-semibold">Step {step.step}</div>
                        <div className="text-sm text-gray-400 capitalize">
                          {step.serviceType.replace('_', ' ')}
                        </div>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-semibold text-emerald-400">
                        ${step.cost.toFixed(4)}
                      </div>
                      <div className="text-xs text-gray-500">
                        {step.duration}ms
                      </div>
                    </div>
                  </div>
                  <div className="text-xs text-gray-500 mb-2 font-mono">
                    Agent: {step.agentWallet.slice(0, 10)}...{step.agentWallet.slice(-8)}
                  </div>
                  {step.demo && <DemoBadge reason={step.demoReason} />}
                  {step.output !== null && step.output !== undefined && (
                    <div className="mt-2 relative group">
                      <div className="glass rounded-lg p-3 text-sm text-gray-300 max-h-48 overflow-y-auto pr-8">
                        {typeof step.output === 'object' ? JSON.stringify(step.output, null, 2) : String(step.output)}
                      </div>
                      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity">
                        <CopyButton text={typeof step.output === 'object' ? JSON.stringify(step.output, null, 2) : String(step.output)} />
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Payment */}
            {result.settlement && (
              <div className="mt-6 glass rounded-xl p-4 border border-blue-500/30">
                <h3 className="text-lg font-semibold mb-2 flex items-center gap-2">
                  <IoFolderOpen className="w-5 h-5 text-blue-400" />
                  Payment Channel
                </h3>
                <div className="text-sm space-y-2">
                  {result.charged === false ? (
                    <div className="glass rounded-lg p-3 text-yellow-300 text-xs">
                      This run used a demo response, so your signed voucher was discarded and nothing was charged.
                    </div>
                  ) : result.channel ? (
                    <>
                      <div className="flex justify-between">
                        <span className="text-gray-400">Voucher</span>
                        <span className="text-blue-400">#{result.channel.nonce} (signed off-chain, no gas)</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-400">Spent on channel</span>
                        <span className="text-gray-200">{formatWei(result.channel.balanceB)} of {formatWei(result.channel.deposit)} ETH</span>
                      </div>
                      <div className="glass rounded-lg p-3 text-blue-300 text-xs">
                        Nothing was sent on-chain for this run. When you close the channel, one transaction pays the
                        latest voucher and refunds the rest of your deposit.
                      </div>
                    </>
                  ) : null}
                  <div className="flex justify-between">
                    <span className="text-gray-400">Channel</span>
                    <span className="font-mono text-xs text-gray-300">
                      {result.settlement.channelId.slice(0, 12)}...
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Revenue Distribution */}
            {result.revenueDistribution && (
              <div className="mt-6 glass rounded-xl p-4">
                <h3 className="text-lg font-semibold mb-3">Revenue Distribution</h3>
                <div className="space-y-2">
                  {result.revenueDistribution.participants.map((p, i) => (
                    <div key={i} className="flex justify-between text-sm">
                      <span className="text-gray-400 font-mono">
                        {p.wallet.slice(0, 10)}...
                      </span>
                      <span className="text-emerald-400">
                        ${p.payment.toFixed(4)} ({(p.share * 100).toFixed(1)}%)
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}