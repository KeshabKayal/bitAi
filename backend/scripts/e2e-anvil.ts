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
