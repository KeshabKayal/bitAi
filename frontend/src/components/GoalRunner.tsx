import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Clock, Loader2, PenLine, Play, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DemoBadge } from './DemoBadge';
import { openChannelOf, useGoal } from '../hooks/use-goal';
import type { StepProgress } from '../hooks/use-goal';
import { formatWei } from '../services/channel';
import type { GoalPlan, GoalPlanStep, TrialStatus, WalletState, WorkflowResult } from '../types';

const SERVICE_NAMES: Record<string, string> = {
  scraper: 'Web Scraper',
  summarizer: 'Summarizer',
  translation: 'Translator',
  pdf_loader: 'PDF Loader',
};

const EXAMPLE = 'Summarize this article and translate it to Hindi: https://en.wikipedia.org/wiki/Lightning_Network';

function serviceName(type: string) {
  return SERVICE_NAMES[type] ?? type;
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  const content = (output as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : JSON.stringify(output, null, 2);
}

function inputLabel(step: GoalPlanStep, plan: GoalPlan): string {
  if (step.input.from === 'user') return `from your goal: ${step.input.value ?? ''}`;
  return `uses the result of step ${plan.steps.findIndex((s) => s.id === step.input.from) + 1}`;
}

function PlanReview({ plan, busy, onRemove }: { plan: GoalPlan; busy: boolean; onRemove: (id: string) => void }) {
  return (
    <div className="glass rounded-2xl p-6 space-y-3">
      <h2 className="text-xl font-semibold">Plan</h2>
      <ol className="space-y-3">
        {plan.steps.map((step, i) => (
          <li key={step.id} className="glass rounded-xl p-4 flex items-start justify-between gap-4">
            <div className="flex gap-3 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-gradient-to-br from-yellow-500 to-orange-500 flex items-center justify-center font-bold text-black shrink-0">{i + 1}</span>
              <div className="min-w-0">
                <div className="font-semibold">
                  {serviceName(step.service)}
                  {step.targetLanguage && <span className="text-gray-400 font-normal"> to {step.targetLanguage}</span>}
                </div>
                <div className="text-sm text-gray-400 break-words">{inputLabel(step, plan)}</div>
                <div className="text-xs text-gray-500 font-mono">Agent {step.agentWallet.slice(0, 10)}...{step.agentWallet.slice(-6)}{step.fallbacks.length > 0 && ` (+${step.fallbacks.length} fallback at the same price or less)`}</div>
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <div className="text-right">
                <div className="text-emerald-400 font-semibold">${step.priceUsd.toFixed(2)}</div>
                <div className="text-xs text-gray-500">{formatWei(step.priceWei)} ETH</div>
              </div>
              {plan.steps.length > 1 && (
                <button
                  type="button"
                  onClick={() => onRemove(step.id)}
                  disabled={busy}
                  aria-label={`Remove step ${i + 1}`}
                  className="w-8 h-8 rounded-lg bg-red-500/10 hover:bg-red-500/20 flex items-center justify-center text-red-400 disabled:opacity-40"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="flex justify-between border-t border-white/10 pt-3 font-semibold">
        <span>Total for the whole plan</span>
        <span className="text-emerald-400">${plan.totalUsd.toFixed(2)} <span className="text-xs text-gray-500">({formatWei(plan.totalWei)} ETH)</span></span>
      </div>
    </div>
  );
}

const STATE_LABELS: Record<StepProgress['state'], string> = {
  running: 'Running',
  retrying: 'Retrying',
  fallback: 'Trying another agent',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

function StepState({ progress }: { progress?: StepProgress }) {
  const active = progress && !['done', 'failed', 'stopped'].includes(progress.state);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [active]);

  if (!progress) return <span className="text-gray-500 flex items-center gap-2"><Clock className="w-4 h-4" /> Waiting</span>;
  const seconds = ((active ? Math.max(0, now - progress.startedAt) : progress.elapsedMs) / 1000).toFixed(1);
  const color = progress.state === 'done' ? 'text-emerald-400' : progress.state === 'failed' ? 'text-red-400' : progress.state === 'stopped' ? 'text-gray-400' : 'text-amber-300';
  const Icon = progress.state === 'done' ? CheckCircle2 : active ? Loader2 : AlertTriangle;
  return (
    <span className={`flex items-center gap-2 ${color}`}>
      <Icon className={`w-4 h-4 ${active ? 'animate-spin' : ''}`} /> {STATE_LABELS[progress.state]} · {seconds}s
    </span>
  );
}

function LiveRun({ plan, progress }: { plan: GoalPlan; progress: Record<string, StepProgress> }) {
  return (
    <div className="glass rounded-2xl p-6 space-y-3" aria-live="polite">
      <h2 className="text-xl font-semibold">Running</h2>
      <ol className="space-y-3">
        {plan.steps.map((step, i) => {
          const p = progress[step.id];
          return (
            <li key={step.id} className="glass rounded-xl p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold">{i + 1}. {serviceName(step.service)}{step.targetLanguage && ` to ${step.targetLanguage}`}</div>
                <StepState progress={p} />
              </div>
              {p?.message && <div className="text-xs text-amber-300">{p.message}</div>}
              {p?.result?.demo && <DemoBadge reason={p.result.demoReason} />}
              {p?.result && <div className="text-sm text-gray-200 whitespace-pre-wrap max-h-60 overflow-y-auto">{outputText(p.result.output)}</div>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function RunResult({ result, trial }: { result: WorkflowResult; trial: boolean }) {
  return (
    <div className={`glass rounded-2xl p-6 border space-y-4 ${result.success ? 'border-emerald-500/20' : 'border-red-500/30'}`}>
      <h2 className="text-xl font-semibold flex items-center gap-2">
        {result.success ? <CheckCircle2 className="w-5 h-5 text-emerald-400" /> : <AlertTriangle className="w-5 h-5 text-red-400" />}
        {result.success ? 'Done' : 'The run failed'}
      </h2>
      {!result.success && <p className="text-red-300">{result.error}{result.charged === false && ' (not charged)'}</p>}
      {result.finalOutput && (
        <div className="rounded-xl p-4 bg-emerald-500/5 border border-emerald-500/20">
          <div className="text-sm font-semibold text-emerald-300 mb-2">Result</div>
          <div className="text-gray-100 whitespace-pre-wrap max-h-96 overflow-y-auto">{result.finalOutput}</div>
        </div>
      )}
      <h3 className="text-sm font-semibold text-gray-300">Output of each step</h3>
      {result.steps.map((step) => (
        <div key={step.step} className="glass rounded-xl p-4">
          <div className="text-sm text-gray-400 mb-2">
            Step {step.step}: {serviceName(step.serviceType)} ({(step.duration / 1000).toFixed(1)}s)
            {step.fallbackFrom && <span className="text-amber-300"> done by a fallback agent, same price</span>}
            {!step.fallbackFrom && (step.attempts ?? 1) > 1 && <span className="text-amber-300"> worked on the second try</span>}
          </div>
          {step.demo && <DemoBadge reason={step.demoReason} />}
          <div className="text-sm text-gray-200 whitespace-pre-wrap max-h-60 overflow-y-auto">{outputText(step.output)}</div>
        </div>
      ))}
      {result.success && (
        <p className="text-sm text-gray-400">
          {result.charged ? `Charged $${result.totalCost.toFixed(2)} with one voucher (off-chain, no gas).` : trial ? 'Free trial, no payment.' : 'Nothing was charged for this run.'}
        </p>
      )}
    </div>
  );
}

const PAID_FLOW = [
  'Connect a wallet and open a payment channel: one transaction that deposits test ETH into the contract.',
  'Type a goal. You see the plan with each agent, its price and the total before anything runs.',
  'Approve it by signing one voucher for that total. Signing costs no gas.',
  'The voucher counts only if every step gives a real result. Close the channel to pay for what you used and get the rest back.',
];

function TrialPanel({ trial, goal, busy, onRun }: { trial: TrialStatus; goal: string; busy: boolean; onRun: () => void }) {
  const { goalLength, runsPerVisitor } = trial.limits;
  const tooLong = goal.trim().length > goalLength;
  const blocked = busy || !trial.available || trial.runsLeft === 0 || !goal.trim() || tooLong;
  return (
    <div className="grid md:grid-cols-2 gap-4">
      <div className="glass rounded-2xl p-6 border border-emerald-500/20 space-y-3">
        <h2 className="text-lg font-semibold text-emerald-300">Free trial, no payment</h2>
        <p className="text-sm text-gray-300">
          Run the goal above without a wallet. Real AI output, up to {goalLength} characters and 3 steps, {runsPerVisitor} runs a day.
        </p>
        <Button onClick={onRun} disabled={blocked} className="bg-emerald-500 hover:bg-emerald-400 text-black font-semibold">
          <Play className="w-4 h-4 mr-2" /> Run for free
        </Button>
        <p className="text-xs text-gray-400">
          {!trial.available ? 'The free trial is not available on this server.'
            : tooLong ? `Shorten the goal to ${goalLength} characters (now ${goal.trim().length}).`
            : trial.runsLeft === 0 ? 'No free runs left today.'
            : `${trial.runsLeft} free ${trial.runsLeft === 1 ? 'run' : 'runs'} left today`}
        </p>
      </div>
      <div className="glass rounded-2xl p-6 space-y-3">
        <h2 className="text-lg font-semibold">How the paid flow works</h2>
        <ol className="text-sm text-gray-300 space-y-2 list-decimal list-inside">
          {PAID_FLOW.map((step) => <li key={step}>{step}</li>)}
        </ol>
      </div>
    </div>
  );
}

interface Props {
  wallet: WalletState;
  refreshBalance: () => Promise<void>;
}

export function GoalRunner({ wallet, refreshBalance }: Props) {
  const [goal, setGoal] = useState('');
  const { phase, plan, infeasible, result, error, progress, trial, makePlan, removeStep, approveAndRun, runTrial, cancel } = useGoal(wallet, refreshBalance);
  const channel = openChannelOf(wallet);
  const isTrial = plan?.planId === '';
  const busy = phase === 'planning' || phase === 'signing' || phase === 'running';
  const paidBlocker = !wallet.address ? 'Connect your wallet to run this plan.' : !channel ? 'Open a payment channel in the Wallet section to run this plan.' : null;

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-3xl font-bold gradient-text flex items-center gap-3"><Sparkles className="w-7 h-7 text-amber-400" /> Goal</h1>
        <p className="text-gray-400 mt-1">Say what you want. You get a plan with a fixed price, approve it once, and the agents do the rest.</p>
      </div>

      <form
        className="glass rounded-2xl p-6 border border-amber-500/20 space-y-4"
        onSubmit={(e) => { e.preventDefault(); if (goal.trim()) void makePlan(goal); }}
      >
        <label htmlFor="goal" className="block text-lg font-semibold">Your goal</label>
        <textarea
          id="goal"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          disabled={busy}
          maxLength={4000}
          placeholder={EXAMPLE}
          className="w-full h-28 p-4 glass rounded-xl text-white placeholder-gray-500 focus:border-amber-500/50 focus:outline-none resize-none border border-white/10"
        />
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy || !goal.trim()} className="bg-gradient-to-r from-yellow-400 to-orange-500 text-black font-semibold">
            {phase === 'planning' ? <><Loader2 className="w-4 h-4 animate-spin mr-2" /> Planning...</> : <>Make a plan <ArrowRight className="w-4 h-4 ml-2" /></>}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setGoal(EXAMPLE)}>Use an example</Button>
        </div>
      </form>

      {!wallet.address && trial && <TrialPanel trial={trial} goal={goal} busy={busy} onRun={() => void runTrial(goal)} />}

      {infeasible && (
        <div role="status" className="glass rounded-xl p-4 border border-amber-500/30 text-amber-200 flex gap-3">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <div><span className="font-semibold">This goal can't be done with the available agents.</span> {infeasible}</div>
        </div>
      )}
      {error && (
        <div role="alert" className="glass rounded-xl p-4 border border-red-500/30 text-red-300 flex gap-3">
          <AlertTriangle className="w-5 h-5 shrink-0" /> {error}
        </div>
      )}

      {plan && phase !== 'done' && (
        <>
          {phase === 'running'
            ? <>
                <LiveRun plan={plan} progress={progress} />
                {!isTrial && <p className="text-sm text-gray-300">You can close this page. The run finishes on the server, and the result will be here when you come back in this browser (kept for 7 days).</p>}
              </>
            : <PlanReview plan={plan} busy={busy} onRemove={(id) => void removeStep(id)} />}
          {isTrial ? <p className="text-sm text-emerald-300">Free trial, no payment</p> : <>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={() => void approveAndRun()}
              disabled={busy || Boolean(paidBlocker)}
              className="bg-gradient-to-r from-yellow-400 to-orange-500 text-black font-semibold"
            >
              {phase === 'signing' || phase === 'running'
                ? <><Loader2 className="w-4 h-4 animate-spin mr-2" /> {phase === 'signing' ? 'Waiting for your signature...' : 'Running...'}</>
                : <><PenLine className="w-4 h-4 mr-2" /> Approve and sign for ${plan.totalUsd.toFixed(2)}</>}
            </Button>
            <Button variant="ghost" onClick={cancel} disabled={busy}>Cancel</Button>
            {paidBlocker && <span className="text-sm text-gray-400">{paidBlocker}</span>}
          </div>
          <p className="text-xs text-gray-500">One signature covers the whole plan. Once it starts, it runs to the end and is charged even if you close this page. If any step fails or uses a demo response, nothing is charged.</p>
          </>}
        </>
      )}
      {phase === 'running' && !plan && (
        <p className="glass rounded-xl p-4 flex items-center gap-3 text-gray-300"><Loader2 className="w-4 h-4 animate-spin" /> Making a plan...</p>
      )}

      {result && (
        <>
          <RunResult result={result} trial={isTrial} />
          <Button variant="ghost" onClick={cancel}>Clear result</Button>
        </>
      )}
    </div>
  );
}
