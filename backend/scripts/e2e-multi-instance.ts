/**
 * Paid flow across TWO backend processes that share one database, as happens on a host that
 * restarts or redeploys a container while another is still serving (Azure App Service, Render),
 * or runs more than one instance.
 *
 * Instance A registers the channel. Instance B boots afterwards (so it loads the channel from the
 * database), and the paid runs and the close alternate between them. Every voucher must be
 * non-zero and strictly larger than the last, and the close, wherever it is requested, must
 * settle the latest voucher.
 *
 * Needs Anvil with the contract deployed, the Python agent server, and a DISPOSABLE Postgres:
 *
 *   docker run -d --rm --name rc-test-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=rc -p 55432:5432 postgres:16-alpine
 *   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/rc \
 *   CHANNEL_CONTRACT_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3 \
 *   KEEPER_PRIVATE_KEY=<Anvil account #2 key> PLATFORM_WALLET=<Anvil account #1> \
 *   npx tsx scripts/e2e-multi-instance.ts
 *
 * USER_PRIVATE_KEY defaults to Anvil's public test account #4. Never use a real key here.
 */
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import { ethers } from 'ethers';

const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const DB = process.env.TEST_DATABASE_URL || '';
const USER_KEY = process.env.USER_PRIVATE_KEY || '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const PORT_A = 5021;
const PORT_B = 5022;

const ABI = [
    'function open(uint64 duration) payable returns (bytes32)',
    'function channels(bytes32) view returns (address payer, uint64 expiresAt, bool closed, uint256 deposit, uint256 claimed)',
    'event ChannelClosed(bytes32 indexed channelId, uint256 paidToPayee, uint256 refundedToPayer)',
];

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

const children: ChildProcess[] = [];

function startBackend(name: string, port: number): ChildProcess {
    const tsxCli = path.join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const child = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port),
            DATABASE_URL: DB,
            DATABASE_DRIVER: process.env.TEST_DATABASE_DRIVER || 'pg',
            CHAIN_ID: process.env.CHAIN_ID || '31337',
            CHAIN_NAME: 'Anvil',
            RPC_URL: RPC,
            PUBLIC_RPC_URL: RPC,
            NODE_ENV: 'test',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const prefix = (chunk: Buffer) => {
        if (process.env.VERBOSE) process.stdout.write(chunk.toString().replace(/^/gm, `[${name}] `));
    };
    child.stdout?.on('data', prefix);
    child.stderr?.on('data', prefix);
    children.push(child);
    return child;
}

async function waitHealthy(port: number) {
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/health`);
            if (res.ok) return;
        } catch { /* not up yet */ }
        await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Backend on port ${port} did not become healthy`);
}

async function api(port: number, method: 'GET' | 'POST', route: string, body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) throw new Error(`Rate limited on ${route}`);
    return (await res.json()) as any;
}

async function main() {
    if (!DB) throw new Error('Set TEST_DATABASE_URL to a disposable Postgres database (see the header)');
    for (const v of ['CHANNEL_CONTRACT_ADDRESS', 'KEEPER_PRIVATE_KEY', 'PLATFORM_WALLET']) {
        if (!process.env[v]) throw new Error(`Set ${v} (see the header)`);
    }

    const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
    const user = new ethers.Wallet(USER_KEY, provider);

    startBackend('A', PORT_A);
    await waitHealthy(PORT_A);
    const cfg = (await api(PORT_A, 'GET', '/api/wallet/platform-config')).data;
    const contract = new ethers.Contract(cfg.channelContract, ABI, user);

    // 1. Open on-chain, register with instance A
    const deposit = ethers.parseEther('0.001');
    const openTx = await contract.open(cfg.channelDurationSeconds, { value: deposit });
    await openTx.wait();
    const reg = await api(PORT_A, 'POST', `/api/wallet/${user.address}/fund-channel`, { txHash: openTx.hash });
    check('channel registered on instance A', reg.success, reg.error || '');
    const channelId: string = reg.data.channelId;

    // 2. Instance B boots after the channel exists (a restart or redeploy)
    startBackend('B', PORT_B);
    await waitHealthy(PORT_B);

    const scrape = [{ serviceType: 'scraper', input: { url: 'https://example.com' } }];
    let previous = 0n;

    async function paidRun(label: string, port: number, steps: unknown[]) {
        const q = await api(port, 'POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps });
        if (!q.success) {
            check(`${label}: quote`, false, q.error);
            return;
        }
        const cumulative = BigInt(q.data.cumulativeAmount);
        check(`${label}: voucher is non-zero and above the previous one`, cumulative > 0n && cumulative > previous,
            `${previous} -> ${cumulative} wei`);
        const { domain, types, message } = q.data.typedData;
        const signature = await user.signTypedData(domain, types, message);
        const run = (await api(port, 'POST', '/api/orchestrator/workflow', {
            userWallet: user.address, channelId, steps, voucher: { cumulativeAmount: q.data.cumulativeAmount, signature },
        })).data;
        if (!run.success && /timed out|timeout|ReadTimeout/i.test(run.error || '')) {
            console.log(`      (transient agent timeout, retrying once: ${run.error})`);
            return paidRun(label, port, steps);
        }
        check(`${label}: run succeeds and is charged`, run.success && run.charged === true, run.error || '');
        check(`${label}: channel spent equals the signed voucher`, run.channel?.balanceB === cumulative.toString(),
            `${run.channel?.balanceB}`);
        previous = cumulative;
    }

    await paidRun('run 1 on B', PORT_B, scrape);
    await paidRun('run 2 on A', PORT_A, scrape);
    await paidRun('run 3 on B (pinned agent, like the agent card)', PORT_B, [{
        ...scrape[0],
        agentWallet: (await api(PORT_B, 'GET', '/api/agents')).data.find((a: any) => a.services[0].type === 'scraper').wallet,
    }]);

    // 3. Both instances report the same channel state
    for (const [name, port] of [['A', PORT_A], ['B', PORT_B]] as const) {
        const ch = (await api(port, 'GET', `/api/payments/channel/${channelId}`)).data;
        check(`instance ${name} shows the latest voucher`, ch?.balanceB === previous.toString() && ch?.nonce === 3,
            `spent ${ch?.balanceB}, nonce ${ch?.nonce}`);
    }

    // 4. User-initiated close through instance A, which did not commit the latest voucher
    const payeeBefore = await provider.getBalance(cfg.platformWallet);
    const userBefore = await provider.getBalance(user.address);
    const prep = await api(PORT_A, 'POST', '/api/payments/settle', { channel_id: channelId });
    check('close message states the latest amount', prep.success && prep.data.message.includes(`Pay to platform (wei): ${previous}`),
        prep.error || prep.data.message.split('\n')[2]);
    const closeSig = await user.signMessage(prep.data.message);
    const closed = await api(PORT_A, 'POST', '/api/payments/settle/confirm', { channel_id: channelId, signature: closeSig });
    check('channel closed on-chain', closed.success && closed.data?.status === 'settled', closed.error || closed.data?.close_tx_hash);

    const payeeGain = (await provider.getBalance(cfg.platformWallet)) - payeeBefore;
    const userGain = (await provider.getBalance(user.address)) - userBefore;
    check('payee received exactly the latest voucher', payeeGain === previous, `${payeeGain} wei`);
    check('user refunded the rest', userGain === deposit - previous, `${userGain} wei`);
    if (closed.data?.close_tx_hash) {
        const receipt = await provider.getTransactionReceipt(closed.data.close_tx_hash);
        const iface = new ethers.Interface(ABI);
        const ev = receipt?.logs.map((l) => { try { return iface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ChannelClosed');
        check('ChannelClosed event pays the latest voucher', ev?.args.paidToPayee === previous, `${ev?.args.paidToPayee}`);
    }

    // 5. The other instance sees the close and accepts nothing more
    const late = await api(PORT_B, 'POST', '/api/orchestrator/quote', { userWallet: user.address, channelId, steps: scrape });
    check('instance B refuses quotes on the closed channel', late.success === false, late.error);

    console.log(failures === 0 ? '\nAll multi-instance checks passed.' : `\n${failures} check(s) failed.`);
}

main()
    .catch((error) => {
        console.error(error);
        failures++;
    })
    .finally(() => {
        for (const c of children) c.kill();
        process.exit(failures === 0 ? 0 : 1);
    });
