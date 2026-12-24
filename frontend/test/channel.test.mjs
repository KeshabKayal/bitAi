// Wallet flows with a stand-in wallet and backend; the real modules are loaded through Vite.
// Run: npm test
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const USER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const PLATFORM = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const CONTRACT = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const CHANNEL = '0x' + 'ab'.repeat(32);
const TX = '0x' + '11'.repeat(32);

let vite;
let channel;
let api;
let config;
let calls;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true } });
});
after(() => vite.close());

beforeEach(async () => {
  vite.moduleGraph.invalidateAll(); // channel.ts caches the platform config
  ({ api } = await vite.ssrLoadModule('/src/services/api.ts'));
  channel = await vite.ssrLoadModule('/src/services/channel.ts');
  config = {
    platformWallet: PLATFORM, chainId: 84532, chainName: 'Base Sepolia', rpcUrl: 'http://rpc', explorer: '',
    channelContract: CONTRACT, channelDurationSeconds: 86400, paymentsEnabled: true,
  };
  api.getPlatformConfig = async () => ({ data: { data: config } });
  api.fundWalletChannel = async () => ({ data: { success: true } });
  calls = [];
  globalThis.window = {
    ethereum: {
      request: async ({ method }) => {
        calls.push(method);
        if (method === 'eth_chainId') return '0x14a34';
        if (method === 'eth_sendTransaction') return TX;
        if (method === 'eth_getTransactionReceipt') return { status: '0x1' };
        if (method === 'eth_signTypedData_v4') return '0xsigned';
        throw Object.assign(new Error(`rejected ${method}`), { code: 4001 });
      },
    },
  };
});

test('"Confirm the deposit" is announced only after the wallet request is sent', async () => {
  let announcedAfter = null;
  await channel.openChannel(USER, 1n, () => { announcedAfter = calls.at(-1); });
  assert.equal(announcedAfter, 'eth_sendTransaction');
});

test('"Confirm the deposit" is not announced when opening is refused', async () => {
  const refusals = [
    ['payments disabled', () => { config.paymentsEnabled = false; }, USER, /Payments are disabled/],
    ['platform wallet', () => {}, PLATFORM, /platform \(payee\) wallet/],
    ['wrong chain', () => { config.chainId = 1; }, USER, /Switch your wallet/],
  ];
  for (const [name, arrange, address, message] of refusals) {
    vite.moduleGraph.invalidateAll();
    ({ api } = await vite.ssrLoadModule('/src/services/api.ts'));
    api.getPlatformConfig = async () => ({ data: { data: config } });
    channel = await vite.ssrLoadModule('/src/services/channel.ts');
    config = { ...config, chainId: 84532, paymentsEnabled: true };
    arrange();
    calls = [];
    let announced = false;
    await assert.rejects(channel.openChannel(address, 1n, () => { announced = true; }), message, name);
    assert.equal(announced, false, name);
    assert.ok(!calls.includes('eth_sendTransaction'), name);
  }
});

test('a saved run is followed through network errors until it is finished', async () => {
  const { followRun } = await vite.ssrLoadModule('/src/services/saved-run.ts');
  const replies = [
    () => ({ data: { data: { status: 'running', progress: [] } } }),
    () => { throw new Error('Network Error'); },
    () => ({ data: { data: { status: 'finished', result: { success: true } } } }),
  ];
  api.getRun = async () => replies.shift()();
  const seen = [];
  const run = await followRun('id', (r) => seen.push(r.status), new AbortController().signal, 1);
  assert.deepEqual(seen, ['running', 'finished']);
  assert.equal(run.result.success, true);

  api.getRun = async () => { throw Object.assign(new Error('404'), { response: { status: 404 } }); };
  assert.equal(await followRun('id', () => assert.fail(), new AbortController().signal, 1), null);
});

function quoteFor(amount, priceWei = amount) {
  return {
    approvalId: 'a'.repeat(32), previousAmount: '0', amount, cumulativeAmount: amount,
    steps: [{ serviceType: 'scraper', agentWallet: USER, priceUsd: 0.02, priceWei }],
    typedData: {
      domain: { name: 'RogueCapitalPaymentChannel', version: '1', chainId: 84532, verifyingContract: CONTRACT },
      types: { Voucher: [] }, primaryType: 'Voucher', message: { channelId: CHANNEL, cumulativeAmount: amount },
    },
  };
}

test('a plan is signed only for the total on screen', async () => {
  const plan = { feasible: true, planId: 'p', goal: 'g', steps: [], totalUsd: 0.02, totalWei: '20' };
  api.approvePlan = async () => ({ data: { data: quoteFor('20') } });
  assert.equal((await channel.approvePlan(USER, CHANNEL, plan)).voucher.cumulativeAmount, '20');

  calls = [];
  api.approvePlan = async () => ({ data: { data: quoteFor('21') } });
  await assert.rejects(channel.approvePlan(USER, CHANNEL, plan), /not the total you approved/);
  api.approvePlan = async () => ({ data: { data: quoteFor('20', '19') } });
  await assert.rejects(channel.approvePlan(USER, CHANNEL, plan), /does not match the step prices/);
  assert.ok(!calls.includes('eth_signTypedData_v4'));
});
