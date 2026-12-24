import { useCallback, useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { api } from '../services/api';
import { approvePlan, formatWei } from '../services/channel';
import type { GoalPlan, StepEvent, TrialStatus, WalletState, WorkflowResult } from '../types';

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

    const [trial, setTrial] = useState<TrialStatus | null>(null);
    const guest = !wallet.address;

    const loadTrial = useCallback(() => {
        api.getTrial().then((res) => setTrial(res.data.data)).catch(() => setTrial(null));
    }, []);
    useEffect(() => {
        if (guest) loadTrial();
    }, [guest, loadTrial]);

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

    /** One short goal without a wallet: no channel, no voucher, no charge. */
    const runTrial = async (goal: string) => {
        reset();
        setPhase('running');
        try {
            const run = await api.runTrial(goal, (steps) => setPlan({
                feasible: true, planId: '', goal, steps, totalUsd: 0, totalWei: '0',
            }), onStep);
            setResult(run);
            setPhase('done');
        } catch (err) {
            setPlan(null);
            setError(errorText(err, 'The free trial failed'));
            setPhase('idle');
        } finally {
            loadTrial();
        }
    };

    return { trial, runTrial, phase, plan, infeasible, result, error, progress, makePlan, removeStep, approveAndRun, cancel: reset };
}
