import { useState } from 'react';
import { toast } from 'react-hot-toast';
import { api } from '../services/api';
import { approvePlan, formatWei } from '../services/channel';
import type { GoalPlan, StepEvent, WalletState, WorkflowResult } from '../types';

export type GoalPhase = 'idle' | 'planning' | 'review' | 'signing' | 'running' | 'done';

/** The latest event of a step, plus when it started, for the running timer. */
export interface StepProgress extends StepEvent {
    startedAt: number;
}

function errorText(error: unknown, fallback: string): string {
    const e = error as { response?: { data?: { error?: string } }; message?: string; code?: number };
    if (e.code === 4001) return 'Signature rejected in the wallet. Nothing was run or charged.';
    return e.response?.data?.error || e.message || fallback;
}

/** The wallet's open, unexpired channel, if any. */
export function openChannelOf(wallet: WalletState) {
    return wallet.channels.find((ch) => ch.status === 'open' && new Date(ch.expiresAt).getTime() > Date.now());
}

/** Goal -> plan -> review -> one signed voucher -> run. */
export function useGoal(wallet: WalletState, refreshBalance: () => Promise<void>) {
    const [phase, setPhase] = useState<GoalPhase>('idle');
    const [plan, setPlan] = useState<GoalPlan | null>(null);
    const [infeasible, setInfeasible] = useState<string | null>(null);
    const [result, setResult] = useState<WorkflowResult | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [progress, setProgress] = useState<Record<string, StepProgress>>({});

    const onStep = (event: StepEvent) =>
        setProgress((prev) => ({ ...prev, [event.id]: { ...event, startedAt: prev[event.id]?.startedAt ?? Date.now() } }));

    const reset = () => {
        setPhase('idle');
        setPlan(null);
        setInfeasible(null);
        setResult(null);
        setError(null);
        setProgress({});
    };

    const makePlan = async (goal: string) => {
        reset();
        setPhase('planning');
        try {
            const data = (await api.planGoal(goal)).data.data;
            if (data.feasible) {
                setPlan(data);
                setPhase('review');
            } else {
                setInfeasible(data.reason);
                setPhase('idle');
            }
        } catch (err) {
            setError(errorText(err, 'Planning failed'));
            setPhase('idle');
        }
    };

    const removeStep = async (stepId: string) => {
        if (!plan) return;
        setError(null);
        try {
            const data = (await api.removePlanStep(plan.planId, stepId)).data.data;
            if (data.feasible) setPlan(data);
        } catch (err) {
            setError(errorText(err, 'Could not remove the step'));
        }
    };

    const approveAndRun = async () => {
        const channel = openChannelOf(wallet);
        if (!plan || !wallet.address || !channel) return;
        setError(null);
        setPhase('signing');
        try {
            const request = await approvePlan(wallet.address, channel.channelId, plan, (quote) => {
                toast(`Sign one voucher for ${formatWei(quote.amount)} ETH in your wallet (no gas)`, { icon: '✍️' });
            });
            setProgress({});
            setPhase('running');
            const run = await api.runPlan(request, onStep);
            setResult(run);
            setPhase('done');
            void refreshBalance();
        } catch (err) {
            setError(errorText(err, 'The run failed'));
            setPhase('review');
        }
    };

    return { phase, plan, infeasible, result, error, progress, makePlan, removeStep, approveAndRun, cancel: reset };
}
