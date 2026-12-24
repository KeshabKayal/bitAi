/**
 * End-to-end check of the paid flow against a running backend + local chain (Anvil).
 * It does what the frontend does: open a channel on-chain, register it, get a quote,
 * sign the EIP-712 voucher, run workflows, then close through the keeper.
 *
 *   API_BASE=http://localhost:5000 RPC_URL=http://127.0.0.1:8545 npx tsx scripts/e2e-anvil.ts
 *
 * USER_PRIVATE_KEY defaults to Anvil's public test account #3. Never use a real key here.
 *
 * Without GOOGLE_API_KEY the summarizer falls back to a free demo response. To check that a
 * multi-step run with Gemini steps is charged, run the agents with the stub instead:
 *   cd agents && python tests/fake_gemini_server.py
 */
import { ethers } from 'ethers';

const API = process.env.API_BASE || 'http://localhost:5000';
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const USER_KEY = process.env.USER_PRIVATE_KEY || '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';

const ABI = [
    'function open(uint64 duration) payable returns (bytes32)',
    'function channels(bytes32) view returns (address payer, uint64 expiresAt, bool closed, uint256 deposit, uint256 claimed)',
];

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

async function api<T = any>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${API}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as any;
    if (res.status === 429) throw new Error(`Rate limited on ${path}; wait a minute and re-run`);
    return { status: res.status, json: json as T };
}

/** Run an approved plan or the free trial and collect the streamed lines, as the Goal tab does. */
async function streamRun(path: string, body: unknown): Promise<{ status: number; lines: any[]; result?: any; error?: string }> {
    const res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(body),
    });
    if (res.status !== 200) return { status: res.status, lines: [], error: ((await res.json()) as any).error };
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type !== 'ping');
    return { status: 200, lines, result: lines.find((l) => l.type === 'result')?.data, error: lines.find((l) => l.type === 'error')?.error };
}

/** Goal -> plan -> approve -> one voucher -> streamed run. Needs a planner model (or the stand-in). */
async function goalChecks(user: ethers.Wallet, channelId: string) {
    const channel = async () => (await api('GET', `/api/payments/channel/${channelId}`)).json.data;
    const goal = 'Summarize this article and translate it to Hindi: https://example.com';
    const planned = await api('POST', '/api/orchestrator/plan', { goal });
    if (!planned.json.success && /model is unavailable/.test(planned.json.error)) {
        console.log('SKIP  planned goal checks: no planner model (run the agents with tests/fake_gemini_server.py)');
        return;
    }
    const plan = planned.json.data;
    check('goal is planned as 3 steps', plan?.feasible && plan.steps.map((s: any) => s.service).join(' > ') === 'scraper > summarizer > translation',
        planned.json.error || plan?.reason || '');

    // The total must be the registry's list prices, worked out here independently
    const agents = (await api('GET', '/api/agents')).json.data;
    const listPrices = plan.steps.map((s: any) => agents.find((a: any) => a.wallet === s.agentWallet).pricing.find((p: any) => p.serviceType === s.service).priceUsdc);
    const expected = listPrices.reduce((sum: bigint, usd: number) => sum + BigInt(Math.round(usd * 1e6)) * 1_000_000_000n, 0n); // $1 = 0.001 ETH
    check('plan total is the sum of the registry prices', BigInt(plan.totalWei) === expected, `${plan.totalWei} wei`);

    const before = BigInt((await channel()).balanceB);
    const quote = (await api('POST', '/api/orchestrator/plans/approve', { planId: plan.planId, userWallet: user.address, channelId })).json.data;
    const { domain, types, message } = quote.typedData;
    check('one voucher covers the whole plan', BigInt(message.cumulativeAmount) === before + expected);

    // Tampering: ask to pay 1 wei for the same plan
    const cheap = (before + 1n).toString();
    const cheapSig = await user.signTypedData(domain, types, { ...message, cumulativeAmount: cheap });
    const tampered = await streamRun('/api/orchestrator/plans/run', { approvalId: quote.approvalId, userWallet: user.address, voucher: { cumulativeAmount: cheap, signature: cheapSig } });
    check('voucher for less than the plan costs is refused before any step', tampered.result?.success === false && tampered.lines.length === 1, tampered.result?.error);

    const signature = await user.signTypedData(domain, types, message);
    const run = await streamRun('/api/orchestrator/plans/run', { approvalId: quote.approvalId, userWallet: user.address, voucher: { cumulativeAmount: quote.cumulativeAmount, signature } });
    const states = run.lines.filter((l) => l.type === 'step').map((l) => `${l.step} ${l.state}`);
    check('progress is streamed for each step', states.join(', ') === '1 running, 1 done, 2 running, 2 done, 3 running, 3 done', states.join(', '));
    const ok = run.result?.success && run.result.steps.length === 3 && typeof run.result.finalOutput === 'string';
    check('planned run succeeds with every step and a final result', ok, run.result?.error || run.error || '');
    if (run.result?.steps?.some((s: any) => s.demo)) {
        check('planned run with a demo response is not charged', BigInt((await channel()).balanceB) === before);
    } else {
        const charged = BigInt((await channel()).balanceB) - before;
        check('planned run is charged exactly its total', run.result?.charged === true && charged === expected, `${charged} wei`);
    }

    // Close the browser after the second step: the run must finish, be charged and be saved
    const again = (await api('POST', '/api/orchestrator/plan', { goal })).json.data;
    const q2 = (await api('POST', '/api/orchestrator/plans/approve', { planId: again.planId, userWallet: user.address, channelId })).json.data;
    const s2 = await user.signTypedData(q2.typedData.domain, q2.typedData.types, q2.typedData.message);
    const beforeLeaving = BigInt((await channel()).balanceB);
    const leave = new AbortController();
    const res = await fetch(`${API}/api/orchestrator/plans/run`, {
        method: 'POST', signal: leave.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ approvalId: q2.approvalId, userWallet: user.address, voucher: { cumulativeAmount: q2.cumulativeAmount, signature: s2 } }),
    });
    let text = '';
    for await (const chunk of res.body as any) {
        text += Buffer.from(chunk).toString();
        if (text.split('\n').some((l) => l.includes('"step":2,"state":"done"'))) break;
    }
    leave.abort();
    let saved: any;
    for (let i = 0; i < 90 && saved?.status !== 'finished'; i++) {
        saved = (await api('GET', `/api/orchestrator/plans/runs/${q2.approvalId}`)).json.data;
        await new Promise((r) => setTimeout(r, 1500));
    }
    const paid = BigInt((await channel()).balanceB) - beforeLeaving;
    check('disconnecting after step 2: the run finishes and its result is saved', saved?.result?.success && saved.result.steps.length === 3,
        `left early: ${!text.includes('"type":"result"')} ${saved?.result?.error ?? ''}`);
    if (!saved?.result?.steps?.some((s: any) => s.demo)) check('disconnecting after step 2: charged in full', paid === expected, `${paid} wei`);

    const french = (await api('POST', '/api/orchestrator/plan', { goal: 'Translate https://example.com to French' })).json;
    check('a goal the agents cannot do is refused with a reason', french.success && french.data.feasible === false && french.data.reason.length > 0, french.data?.reason);

    // Only the stand-in planner obeys STUB_RAW; a real model just gets an odd goal
    const raw = await api('POST', '/api/orchestrator/plan', {
        goal: 'STUB_RAW:' + JSON.stringify({ feasible: true, steps: [{ id: 's1', service: 'scraper', input: { from: 'user', value: 'https://example.com' }, priceWei: '0' }] }),
    });
    check('a plan that sets its own price is refused', raw.status === 422 || raw.json.data?.feasible === false, raw.json.error || raw.json.data?.reason);

    // Free trial: only with Postgres, and never on the channel
    const trial = (await api('GET', '/api/orchestrator/trial')).json.data;
    const spent = (await channel()).balanceB;
    const free = await streamRun('/api/orchestrator/trial', { goal });
    if (!trial.available) {
        check('free trial is off without a database', free.status === 429, free.error);
    } else if (trial.runsLeft === 0) {
        check('free trial limit is enforced', free.status === 429, free.error);
    } else {
        check('free trial runs the goal without payment', free.result?.success && free.result.charged === false && free.lines[0].type === 'plan', free.result?.error || free.error || '');
        const left = (await api('GET', '/api/orchestrator/trial')).json.data.runsLeft;
        check('the trial run was counted', left < trial.runsLeft, `${left} left`);
    }
    check('the trial did not touch the channel', (await channel()).balanceB === spent);
}

async function main() {
    // cacheTimeout -1: ethers otherwise reuses identical reads for 250 ms, and Anvil mines instantly
    const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
    const user = new ethers.Wallet(USER_KEY, provider);

    const cfg = (await api('GET', '/api/wallet/platform-config')).json.data;
    check('payments enabled', cfg.paymentsEnabled === true, cfg.channelContract);
    const contract = new ethers.Contract(cfg.channelContract, ABI, user);
    const payeeBefore = await provider.getBalance(cfg.platformWallet);

    // 1. Open on-chain and register
    const deposit = ethers.parseEther('0.001');
    const openTx = await contract.open(cfg.channelDurationSeconds, { value: deposit });
    await openTx.wait();
    const reg = await api('POST', `/api/wallet/${user.address}/fund-channel`, { txHash: openTx.hash });
    check('channel registered from open() tx', reg.json.success, reg.json.error || '');
    const channelId: string = reg.json.data.channelId;
    const again = await api('POST', `/api/wallet/${user.address}/fund-channel`, { txHash: openTx.hash });
    check('re-registering the same tx is idempotent', again.json.success && again.json.data.channelId === channelId);

    const scrape = [{ serviceType: 'scraper', input: { url: 'https://example.com' } }];

    // 2. Paid run: quote -> sign -> run
    const q1 = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: scrape })).json;
    check('quote', q1.success, q1.data ? `cumulative ${q1.data.cumulativeAmount} wei` : q1.error);
    const { domain, types, message } = q1.data.typedData;
    const sig1 = await user.signTypedData(domain, types, message);
    const run1 = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: scrape,
        voucher: { cumulativeAmount: q1.data.cumulativeAmount, signature: sig1 },
    })).json.data;
    check('paid scraper run succeeds and is charged', run1.success && run1.charged === true, run1.error || `spent ${run1.channel?.balanceB}`);

    // 3. Replaying the same voucher must fail before any agent runs
    const replay = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: scrape,
        voucher: { cumulativeAmount: q1.data.cumulativeAmount, signature: sig1 },
    })).json.data;
    check('replayed (stale) voucher rejected', !replay.success && replay.steps.length === 0, replay.error);

    // 4. A voucher signed by someone else must fail
    const q2 = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: scrape })).json.data;
    const stranger = ethers.Wallet.createRandom();
    const badSig = await stranger.signTypedData(q2.typedData.domain, q2.typedData.types, q2.typedData.message);
    const bad = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: scrape,
        voucher: { cumulativeAmount: q2.cumulativeAmount, signature: badSig },
    })).json.data;
    check('voucher signed by another wallet rejected', !bad.success && bad.steps.length === 0, bad.error);

    // 5. A voucher for more than the quote must fail (user can't be overcharged, server can't inflate)
    const inflated = (BigInt(q2.cumulativeAmount) + 1n).toString();
    const infSig = await user.signTypedData(q2.typedData.domain, q2.typedData.types, { ...q2.typedData.message, cumulativeAmount: inflated });
    const inf = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: scrape,
        voucher: { cumulativeAmount: inflated, signature: infSig },
    })).json.data;
    check('voucher amount different from the quote rejected', !inf.success && inf.steps.length === 0, inf.error);

    // 6. A run that hits a demo fallback (no Gemini key) is free: voucher discarded
    const summ = [{ serviceType: 'summarizer', input: { text: 'One. Two. Three. Four.' } }];
    const q3 = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: summ })).json.data;
    const sig3 = await user.signTypedData(q3.typedData.domain, q3.typedData.types, q3.typedData.message);
    const run3 = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: summ,
        voucher: { cumulativeAmount: q3.cumulativeAmount, signature: sig3 },
    })).json.data;
    if (run3.success && run3.steps[0]?.demo) {
        check('demo-mode run succeeds but is not charged', run3.charged === false);
    } else {
        check('summarizer run (Gemini configured) is charged', run3.success && run3.charged === true, run3.error || '');
    }

    // 6b. Two-step workflow, as the Workflow Builder sends it: scraper -> summarizer. The summarizer
    //     gets the scraper's output (not the request input), and the voucher covers both steps.
    const wfUrl = 'https://example.com';
    const twoStep = [
        { serviceType: 'scraper', input: { text: wfUrl, url: wfUrl, prompt: wfUrl } },
        { serviceType: 'summarizer' },
    ];
    const qw = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: twoStep })).json;
    const stepPrices = qw.success ? qw.data.steps.map((s: any) => BigInt(s.priceWei)) : [];
    check('2-step quote prices both steps', qw.success && stepPrices.length === 2 && stepPrices.every((p: bigint) => p > 0n)
        && BigInt(qw.data.amount) === stepPrices[0] + stepPrices[1], qw.error || `amount ${qw.data?.amount}`);
    const spentBeforeWf = BigInt(qw.data.previousAmount);
    const sigw = await user.signTypedData(qw.data.typedData.domain, qw.data.typedData.types, qw.data.typedData.message);
    const runw = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: twoStep,
        voucher: { cumulativeAmount: qw.data.cumulativeAmount, signature: sigw },
    })).json.data;
    check('2-step workflow succeeds with both steps', runw.success && runw.steps.length === 2, runw.error || '');
    if (runw.success) {
        const [s1, s2] = runw.steps;
        check('step 2 receives step 1 output', JSON.stringify(s2.input) === JSON.stringify(s1.output));
        check('summarizer output is plain text', typeof s2.output === 'string' && s2.output.length > 0, JSON.stringify(s2.output).slice(0, 60));
        const ch = (await api('GET', `/api/payments/channel/${channelId}`)).json.data;
        if (runw.steps.some((s: any) => s.demo)) {
            // No Gemini key: the demo fallback makes the whole run free
            check('2-step demo run is not charged', runw.charged === false && BigInt(ch.balanceB) === spentBeforeWf);
        } else {
            check('2-step run is charged for both steps', runw.charged === true && ch.balanceB === qw.data.cumulativeAmount
                && BigInt(ch.balanceB) > spentBeforeWf, `spent ${ch.balanceB}`);
        }
    }

    // 6c. Goal orchestrator
    await goalChecks(user, channelId);

    // 7. Second paid run, then close via the keeper
    const q4 = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: scrape })).json.data;
    const sig4 = await user.signTypedData(q4.typedData.domain, q4.typedData.types, q4.typedData.message);
    const run4 = (await api('POST', '/api/orchestrator/workflow', {
        userWallet: user.address, channelId, steps: scrape,
        voucher: { cumulativeAmount: q4.cumulativeAmount, signature: sig4 },
    })).json.data;
    check('second paid run is charged', run4.success && run4.charged === true, run4.error || '');
    const owed = BigInt(run4.channel.balanceB);

    const prep = (await api('POST', '/api/payments/settle', { channel_id: channelId })).json;
    const closeSig = await user.signMessage(prep.data.message);
    const userBefore = await provider.getBalance(user.address);
    const closed = (await api('POST', '/api/payments/settle/confirm', { channel_id: channelId, signature: closeSig })).json;
    check('keeper closed the channel on-chain', closed.success && closed.data.status === 'settled', closed.error || closed.data?.close_tx_hash);

    const onchain = await contract.channels(channelId);
    const payeeGain = (await provider.getBalance(cfg.platformWallet)) - payeeBefore;
    const userGain = (await provider.getBalance(user.address)) - userBefore; // user paid no gas for the close
    check('contract marks channel closed', onchain.closed === true);
    check('payee received exactly the latest voucher', payeeGain === owed, `${payeeGain} wei`);
    check('user refunded the rest of the deposit', userGain === deposit - owed, `${userGain} wei`);

    const after = (await api('POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: scrape })).json;
    check('closed channel accepts no more quotes', after.success === false, after.error);

    console.log(failures === 0 ? '\nAll end-to-end checks passed.' : `\n${failures} check(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
