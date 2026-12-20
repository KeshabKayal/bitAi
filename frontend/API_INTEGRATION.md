# Frontend API integration

How the frontend talks to the backend and the wallet. The endpoints themselves are documented in
[../docs/api-reference.md](../docs/api-reference.md).

## Files

| File | Purpose |
|---|---|
| `src/services/api.ts` | Typed axios client, one method per backend endpoint. The base URL is `VITE_API_BASE_URL` (default `http://localhost:5000`). |
| `src/services/channel.ts` | Everything that touches the wallet for payments: chain switch, open, voucher checks and signing, close, reclaim, wei formatting. |
| `src/hooks/use-wallet.ts` | Connect/disconnect, login signature, balance and channel list. |
| `src/types/index.ts` | Request and response types shared by the above. |
| `src/data/benchmark.json` | Measured gas benchmark, written by `backend/scripts/benchmark.ts`, shown by `GasSavings` and `PaymentChannelCard`. |

The wallet is reached through `window.ethereum` (MetaMask or any EIP-1193 provider). ethers is used for ABI encoding and
balances. There is no wagmi or RainbowKit.

## Chain configuration

Nothing chain-specific is hardcoded. `getPlatformConfig()` reads `GET /api/wallet/platform-config` once:
the chain id, name, RPC URL, explorer, contract address, channel duration, and whether payments are enabled.
`ensureChain()` asks the wallet to switch to that chain, adding it if the wallet doesn't know it. The same build
therefore works against Base Sepolia and a local Anvil chain.

## Payment flow in code

```ts
import { openChannel, runPaidWorkflow, closeChannel, reclaimChannel } from './services/channel';

// 1. One transaction: PaymentChannel.open(duration) with a deposit, then the backend registers it
await openChannel(address, 1_000_000_000_000_000n); // 0.001 ETH

// 2. Per run: quote -> validateQuote -> eth_signTypedData_v4 -> POST /api/orchestrator/workflow
const result = await runPaidWorkflow(address, channelId, [
  { serviceType: 'scraper', input: { url: 'https://example.com' } },
]);
// result.charged === false when a demo fallback made the run free

// 3. Gas-free close request (personal_sign); the keeper closes on-chain
const { closeTxHash } = await closeChannel(address, channelId);

// After expiry, if the channel was never closed: the user reclaims directly from the contract
await reclaimChannel(address, channelId);
```

`validateQuote()` refuses to sign unless all of these hold:

- the EIP-712 domain is `RogueCapitalPaymentChannel` / `1`;
- the chain id and verifying contract match the platform config;
- the message is for this channel;
- the increment equals the sum of the step prices in the quote;
- the cumulative amount equals the previous amount plus that increment.

`WorkflowBuilder` and `AgentCard` both run tasks through `runPaidWorkflow`. `WalletConnect` and
`PaymentChannelCard` provide Open, Sign & Close, and Reclaim.

## Amounts

Channel and voucher amounts are wei **strings**. Format them with `formatWei()` from `services/channel.ts`, which uses
BigInt with no float rounding. Agent prices (`priceUsdc`, `cost`, `totalCost`) are USD list-price numbers.

## Errors

Axios rejects on non-2xx responses; the backend's message is in `error.response.data.error`. The workflow endpoint
returns 200 even for a failed run, so check `data.success` and show `data.error`. Failed runs are never charged.

## Local development

```bash
cp .env.example .env    # VITE_API_BASE_URL=http://localhost:5000
npm install
npm run dev             # http://localhost:5173
```

The backend's `CORS_ORIGINS` must include the frontend's origin.
