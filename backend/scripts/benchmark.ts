/**
 * Gas benchmark: N task payments as (a) individual on-chain ETH transfers vs
 * (b) one PaymentChannel: open + N off-chain EIP-712 vouchers + one keeper close.
 * Gas figures come from transaction receipts, not estimates.
 *
 * Local (Anvil, deploys a fresh contract with Anvil's public test accounts):
 *   anvil &                                   # in another terminal
 *   cd contracts && forge build && cd ../backend
 *   npx tsx scripts/benchmark.ts
 *
 * Base Sepolia (uses an already-deployed contract; you supply throwaway testnet keys
 * in your own shell, they are only read from the environment and never printed):
 *   RPC_URL=https://sepolia.base.org CHANNEL_CONTRACT_ADDRESS=0x... \
 *   USER_PRIVATE_KEY=0x... KEEPER_PRIVATE_KEY=0x... npx tsx scripts/benchmark.ts
 *
 * Options: N (default 100). Writes benchmarks/results.{json,md} and
 * frontend/src/data/benchmark.json.
 */
import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const N = parseInt(process.env.N || '100', 10);
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';

// Anvil's well-known public test accounts (only valid on a local dev chain)
const ANVIL = {
    deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    payee: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    keeper: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
    user: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
};

// Task prices in wei, cycling through the four agents' list prices at 0.001 ETH per $1
const PRICES = [50e12, 30e12, 20e12, 10e12].map((p) => BigInt(p)); // translation, summarizer, scraper, pdf_loader

interface TxGas {
    hash: string;
    gasUsed: bigint;
    effectiveGasPrice: bigint;
    l1Fee: bigint | null; // OP-stack L1 data fee, if the chain reports one
}

async function measure(provider: ethers.JsonRpcProvider, tx: ethers.TransactionResponse): Promise<TxGas> {
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`Transaction failed: ${tx.hash}`);
    const raw = await provider.send('eth_getTransactionReceipt', [tx.hash]);
    return {
        hash: tx.hash,
        gasUsed: receipt.gasUsed,
        effectiveGasPrice: receipt.gasPrice,
        l1Fee: raw?.l1Fee ? BigInt(raw.l1Fee) : null,
    };
}

function totals(txs: TxGas[]) {
    const gasUsed = txs.reduce((s, t) => s + t.gasUsed, 0n);
    const l2FeeWei = txs.reduce((s, t) => s + t.gasUsed * t.effectiveGasPrice, 0n);
    const l1FeeWei = txs.some((t) => t.l1Fee !== null) ? txs.reduce((s, t) => s + (t.l1Fee ?? 0n), 0n) : null;
    return { transactions: txs.length, gasUsed, l2FeeWei, l1FeeWei };
}

async function main() {
    const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
    const { chainId } = await provider.getNetwork();
    const isAnvil = chainId === 31337n;

    const userKey = process.env.USER_PRIVATE_KEY || (isAnvil ? ANVIL.user : '');
    const keeperKey = process.env.KEEPER_PRIVATE_KEY || (isAnvil ? ANVIL.keeper : '');
    if (!userKey || !keeperKey) throw new Error('Set USER_PRIVATE_KEY and KEEPER_PRIVATE_KEY (testnet keys) for non-Anvil chains');
    const user = new ethers.NonceManager(new ethers.Wallet(userKey, provider));
    const keeper = new ethers.Wallet(keeperKey, provider);
    const userAddress = await user.getAddress();

    const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/out/PaymentChannel.sol/PaymentChannel.json'), 'utf8'));

    // Contract: deploy fresh on Anvil, otherwise use the configured deployment
    let contractAddress = process.env.CHANNEL_CONTRACT_ADDRESS || '';
    if (!contractAddress) {
        if (!isAnvil) throw new Error('Set CHANNEL_CONTRACT_ADDRESS for non-Anvil chains');
        const deployer = new ethers.Wallet(ANVIL.deployer, provider);
        const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, deployer);
        const deployed = await factory.deploy(new ethers.Wallet(ANVIL.payee).address, keeper.address);
        await deployed.waitForDeployment();
        contractAddress = await deployed.getAddress();
    }
    const channel = new ethers.Contract(contractAddress, artifact.abi, provider);
    const payee: string = await channel.payee();
    if ((await channel.keeper()).toLowerCase() !== keeper.address.toLowerCase()) {
        throw new Error('KEEPER_PRIVATE_KEY is not the contract keeper');
    }

    const prices = Array.from({ length: N }, (_, i) => PRICES[i % PRICES.length]);
    const total = prices.reduce((s, p) => s + p, 0n);
    console.log(`Chain ${chainId} | contract ${contractAddress} | N=${N} | total ${ethers.formatEther(total)} ETH`);

    // (a) One on-chain transfer per task payment
    console.log(`(a) sending ${N} individual transfers...`);
    const direct: TxGas[] = [];
    for (const price of prices) {
        direct.push(await measure(provider, await user.sendTransaction({ to: payee, value: price })));
    }

    // (b) Channel: one open, N signed vouchers (no transactions), one close
    console.log('(b) open -> vouchers -> close...');
    const openTx = await (channel.connect(user) as ethers.Contract).open(86400, { value: total });
    const openGas = await measure(provider, openTx);
    const openReceipt = await provider.getTransactionReceipt(openTx.hash);
    const opened = openReceipt!.logs.map((l) => { try { return channel.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ChannelOpened');
    const channelId: string = opened!.args.channelId;

    const domain = { name: 'RogueCapitalPaymentChannel', version: '1', chainId, verifyingContract: contractAddress };
    const types = { Voucher: [{ name: 'channelId', type: 'bytes32' }, { name: 'cumulativeAmount', type: 'uint256' }] };
    const signer = new ethers.Wallet(userKey);
    let cumulative = 0n;
    let latestSig = '';
    const signStart = performance.now();
    for (const price of prices) {
        cumulative += price;
        latestSig = await signer.signTypedData(domain, types, { channelId, cumulativeAmount: cumulative });
        // What the backend does per task before running an agent
        if (ethers.verifyTypedData(domain, types, { channelId, cumulativeAmount: cumulative }, latestSig) !== signer.address) {
            throw new Error('voucher verification failed');
        }
    }
    const voucherMs = (performance.now() - signStart) / N;

    const payeeBefore = await provider.getBalance(payee);
    const closeGas = await measure(provider, await (channel.connect(keeper) as ethers.Contract).close(channelId, cumulative, latestSig));
    const payeeGain = (await provider.getBalance(payee)) - payeeBefore;
    if (payeeGain !== total) throw new Error(`payee received ${payeeGain}, expected ${total}`);

    const a = totals(direct);
    const b = totals([openGas, closeGas]);
    const reduction = Number((a.gasUsed - b.gasUsed) * 10000n / a.gasUsed) / 100;
    const breakEven = Math.ceil(Number(openGas.gasUsed + closeGas.gasUsed) / Number(direct[0].gasUsed));

    const network = isAnvil ? 'Anvil (local)' : chainId === 84532n ? 'Base Sepolia' : `chain ${chainId}`;
    const result = {
        network,
        chainId: Number(chainId),
        contract: contractAddress,
        date: new Date().toISOString(),
        n: N,
        totalPaidWei: total.toString(),
        individualTransfers: {
            transactions: a.transactions,
            gasUsed: a.gasUsed.toString(),
            gasPerPayment: (a.gasUsed / BigInt(N)).toString(),
            l2FeeWei: a.l2FeeWei.toString(),
            l1FeeWei: a.l1FeeWei?.toString() ?? null,
        },
        channel: {
            transactions: b.transactions,
            openGas: openGas.gasUsed.toString(),
            closeGas: closeGas.gasUsed.toString(),
            gasUsed: b.gasUsed.toString(),
            l2FeeWei: b.l2FeeWei.toString(),
            l1FeeWei: b.l1FeeWei?.toString() ?? null,
            vouchers: N,
            avgVoucherSignAndVerifyMs: Math.round(voucherMs * 100) / 100,
        },
        gasReductionPercent: reduction,
        breakEvenPayments: breakEven,
        txHashes: { open: openGas.hash, close: closeGas.hash, firstTransfer: direct[0].hash },
    };

    const fmt = (v: string | bigint) => BigInt(v).toLocaleString('en-US');
    const eth = (v: string | null) => (v === null ? 'n/a' : `${ethers.formatEther(v)} ETH`);
    const md = `# Gas benchmark: ${N} task payments

Measured on **${network}** (chain ${chainId}) on ${result.date.slice(0, 10)}, contract \`${contractAddress}\`.
Gas values are \`gasUsed\` from transaction receipts. Generated by \`backend/scripts/benchmark.ts\`.

| | (a) Individual transfers | (b) Payment channel |
|---|---:|---:|
| On-chain transactions | ${a.transactions} | ${b.transactions} (open + close) |
| Total gas used | ${fmt(a.gasUsed)} | ${fmt(b.gasUsed)} |
| Gas per payment | ${fmt(a.gasUsed / BigInt(N))} | ${fmt(b.gasUsed / BigInt(N))} |
| L2 execution fee | ${eth(a.l2FeeWei.toString())} | ${eth(b.l2FeeWei.toString())} |
| L1 data fee (OP stack) | ${eth(result.individualTransfers.l1FeeWei)} | ${eth(result.channel.l1FeeWei)} |

- **Gas reduction:** ${reduction}% (open ${fmt(openGas.gasUsed)} + close ${fmt(closeGas.gasUsed)} gas, versus ${fmt(direct[0].gasUsed)} gas per transfer).
- **Break-even:** the channel uses less gas than individual transfers from ${breakEven} payments per channel.
- **Per-payment work off-chain:** signing and verifying one EIP-712 voucher took ${result.channel.avgVoucherSignAndVerifyMs} ms on average, with no transaction.
- Both runs paid the same ${ethers.formatEther(total)} ETH to the payee (prices cycle through the four agents' list prices).

## Caveats

- **Baseline is the cheapest possible on-chain payment**, a plain 21,000-gas ETH transfer. Per-task payments through a contract or an ERC-20 would cost more each, so the real saving would be larger.
- **Fees in ETH or dollars are estimates.** On Base (an OP-stack L2) every transaction also pays an L1 data fee that depends on Ethereum L1 gas prices and calldata size at the time${isAnvil ? '; Anvil has no L1 fee and a synthetic gas price, so only the gas units above are meaningful' : ''}. Gas units are the stable comparison.
- The channel's close cost is the same whether it carries 1 voucher or 1,000; open + close is a fixed cost per channel, so the saving grows with N.
`;

    fs.mkdirSync(path.join(ROOT, 'benchmarks'), { recursive: true });
    const suffix = isAnvil ? '' : `-${chainId}`;
    fs.writeFileSync(path.join(ROOT, `benchmarks/results${suffix}.json`), JSON.stringify(result, null, 2) + '\n');
    fs.writeFileSync(path.join(ROOT, `benchmarks/results${suffix}.md`), md);
    fs.mkdirSync(path.join(ROOT, 'frontend/src/data'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'frontend/src/data/benchmark.json'), JSON.stringify(result, null, 2) + '\n');

    console.log(md);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
