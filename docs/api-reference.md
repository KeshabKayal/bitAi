# API reference

Base URL: `http://localhost:5000` locally, your Render URL in production.
All responses are JSON: `{ "success": true, "data": ... }` or `{ "success": false, "error": "..." }`.
Amounts on channels and vouchers are **wei as decimal strings**. Agent list prices are USD numbers,
converted at `WEI_PER_USD` (default `1e15` wei = 0.001 ETH per $1).

Browser access is limited to `CORS_ORIGINS`. Rate limits are per IP: workflow 10/min, quote 30/min, uploads 5/min.

| Area | Endpoint |
|---|---|
| Health | `GET /health` |
| Agents | `GET /api/agents`, `GET /api/agents/:wallet`, admin: `POST /api/agents/register`, `PATCH /api/agents/:wallet/reputation`, `DELETE /api/agents/:wallet` |
| Workflows | `POST /api/orchestrator/quote`, `POST /api/orchestrator/workflow`, `GET /api/orchestrator/pricing/:serviceType` |
| Wallet and channels | `GET /api/wallet/platform-config`, `POST /api/wallet/connect`, `GET /api/wallet/:address/balance`, `GET /api/wallet/:address/channels`, `POST /api/wallet/:address/fund-channel` |
| Payments | `GET /api/payments/channel/:channelId`, `GET /api/payments/channel/:channelId/transactions`, `POST /api/payments/settle`, `POST /api/payments/settle/confirm` |
| Analytics | `GET /api/analytics/savings`, `GET /api/analytics/transactions` |
| Files | `POST /api/files/upload` |

---

## Health

### `GET /health`

```json
{ "status": "ok", "timestamp": "2026-12-20T10:00:00.000Z" }
```

## Agents

The registry is seeded on boot with the four agents the Python server implements
(`translation` $0.05, `summarizer` $0.03, `scraper` $0.02, `pdf_loader` $0.01).
Agent wallets are identifiers for routing and reputation; unless `SEED_AGENT_WALLETS` is set they are deterministic
placeholder addresses. Payments go to the platform (the contract payee), not to agent wallets.

### `GET /api/agents?service_type=scraper`

Lists active agents, optionally filtered by service type.

```json
{
  "success": true,
  "data": [{
    "wallet": "0x...",
    "services": [{ "type": "scraper", "description": "..." }],
    "pricing": [{ "serviceType": "scraper", "priceUsdc": 0.02 }],
    "reputation": 500,
    "active": true
  }]
}
```

### `GET /api/agents/:wallet`

One agent, or 404.

### Admin routes

Require `Authorization: Bearer <ADMIN_TOKEN>`; they return 503 when `ADMIN_TOKEN` is unset and 401 for a wrong token.
No route returns or accepts a private key.

| Route | Body | Notes |
|---|---|---|
| `POST /api/agents/register` | `{ "wallet": "0x...", "services": [...], "pricing": [{ "serviceType", "priceUsdc" }] }` | `wallet` is a payout/identity address. Prices below the service's floor are rejected; duplicates are rejected. |
| `PATCH /api/agents/:wallet/reputation` | `{ "delta": 10 }` | |
| `DELETE /api/agents/:wallet` | none | Deactivates the agent. |

## Workflows

A workflow is 1–5 steps. Each step names a `serviceType`, and optionally an `agentWallet` to pin a specific agent;
otherwise the cheapest agent wins, then the highest reputation. Step 1 gets `input`; each later step gets the
previous step's output.

### `POST /api/orchestrator/quote`

Prices a workflow against the payer's channel and returns the EIP-712 voucher to sign.

```json
{
  "userWallet": "0xUser",
  "channelId": "0x<bytes32>",
  "steps": [{ "serviceType": "scraper", "input": { "url": "https://example.com" } }]
}
```

Response:

```json
{
  "success": true,
  "data": {
    "previousAmount": "20000000000000",
    "amount": "20000000000000",
    "cumulativeAmount": "40000000000000",
    "steps": [{ "serviceType": "scraper", "agentWallet": "0x...", "priceUsd": 0.02, "priceWei": "20000000000000" }],
    "typedData": {
      "domain": { "name": "RogueCapitalPaymentChannel", "version": "1", "chainId": 84532, "verifyingContract": "0xContract" },
      "types": { "Voucher": [{ "name": "channelId", "type": "bytes32" }, { "name": "cumulativeAmount", "type": "uint256" }] },
      "primaryType": "Voucher",
      "message": { "channelId": "0x...", "cumulativeAmount": "40000000000000" }
    }
  }
}
```

Errors (400): channel not found or not open, not your channel, channel expires within 5 minutes, or
`cumulativeAmount` would exceed the deposit.

### `POST /api/orchestrator/workflow`

Runs a workflow paid by a signed voucher.

```json
{
  "userWallet": "0xUser",
  "channelId": "0x<bytes32>",
  "steps": [{ "serviceType": "scraper", "input": { "url": "https://example.com" } }],
  "voucher": { "cumulativeAmount": "40000000000000", "signature": "0x<65-byte EIP-712 signature>" }
}
```

Order of operations:

1. **Before any agent runs**, the voucher is checked:
   - it is signed by the channel's payer (EIP-712 over this chain and contract, low-s);
   - `cumulativeAmount` equals what has already been committed plus this workflow's price, exactly;
   - it is within the deposit;
   - the channel is open and not about to expire.
2. Only one paid run per channel at a time; a concurrent request gets an error.
3. The steps run.
4. The voucher is **committed only if every step succeeds with a real result**. If a step fails, or a step used a
   demo fallback, the voucher is discarded and the run is free.

The HTTP status is 200 in both cases; check `data.success`:

```json
{
  "success": true,
  "data": {
    "success": true,
    "charged": true,
    "steps": [{
      "step": 1, "serviceType": "scraper", "agentWallet": "0x...",
      "input": { "url": "https://example.com" }, "output": { "title": "Example Domain", "...": "..." },
      "cost": 0.02, "duration": 812, "outputSizeBytes": 1543,
      "demo": false
    }],
    "totalCost": 0.02,
    "totalDuration": 815,
    "channel": { "channelId": "0x...", "deposit": "1000000000000000", "balanceA": "960000000000000", "balanceB": "40000000000000", "nonce": 2, "status": "open", "...": "..." },
    "settlement": { "autoSettled": false, "channelId": "0x...", "status": "open" },
    "revenueDistribution": { "participants": [{ "wallet": "0x...", "share": 1, "payment": 0.02 }] }
  }
}
```

`revenueDistribution` is a contribution-weighted split of the run's list price, computed for display and logging.
It is not paid out on-chain (see Future Work in the README).

A failed run returns `{ "success": true, "data": { "success": false, "error": "...", "totalCost": 0, "steps": [...] } }`.

**Demo mode:** with `DEMO_MODE=true`, if Gemini fails or is out of quota, `summarizer` returns an extractive summary
(its first sentences) and `translation` returns a fixed, hand-written sample. The step is marked `"demo": true` with a
`demoReason`, `charged` is `false`, and the UI shows a badge. Other failures are always errors.

### `GET /api/orchestrator/pricing/:serviceType`

```json
{ "success": true, "data": [{ "wallet": "0x...", "price": 0.02, "reputation": 510, "active": true }] }
```

## Wallet and channels

### `GET /api/wallet/platform-config`

The chain and contract the frontend should use.

```json
{
  "success": true,
  "data": {
    "platformWallet": "0xPayee",
    "chainId": 84532,
    "chainName": "Base Sepolia",
    "rpcUrl": "https://sepolia.base.org",
    "explorer": "https://sepolia.basescan.org",
    "channelContract": "0xContract",
    "channelDurationSeconds": 86400,
    "paymentsEnabled": true
  }
}
```

### `POST /api/wallet/connect`

Verifies wallet ownership from a `personal_sign` signature. Body: `{ "address", "message", "signature" }`.
Returns the address and its ETH balance.

### `GET /api/wallet/:address/balance`

`{ "eth": "0.0123", "ethWei": "12300000000000000" }`: native balance on the configured chain.

### `GET /api/wallet/:address/channels`

```json
{
  "success": true,
  "data": {
    "address": "0xUser",
    "count": 1,
    "channels": [{
      "channelId": "0x...", "partnerAddress": "0xPayee",
      "deposit": "1000000000000000", "balance": "960000000000000", "spent": "40000000000000",
      "status": "open", "expiresAt": "2026-12-21T10:00:00.000Z"
    }]
  }
}
```

### `POST /api/wallet/:address/fund-channel`

Registers a channel the user opened on-chain with `PaymentChannel.open(duration)`. Body: `{ "txHash": "0x..." }`.

The backend waits up to about 60 s for the receipt, then requires:

- the `ChannelOpened` event comes from the configured contract;
- the event's payer is `:address`;
- the contract's own state agrees (payer matches, channel not closed).

The call is idempotent: registering the same transaction again returns the same channel.
Returns the `PaymentChannel` (see below).

## Payments

`PaymentChannel` shape:

```json
{
  "channelId": "0x<bytes32>",
  "agentA": "0xPayer",
  "agentB": "0xPayee",
  "deposit": "1000000000000000",
  "balanceA": "960000000000000",
  "balanceB": "40000000000000",
  "nonce": 2,
  "status": "open",
  "expiresAt": "2026-12-21T10:00:00.000Z",
  "openTxHash": "0x...",
  "settleTxHash": "0x...",
  "createdAt": "...",
  "updatedAt": "..."
}
```

| Field | Meaning |
|---|---|
| `balanceA` | refundable to the payer if the channel closes now |
| `balanceB` | spent: the latest committed voucher |
| `nonce` | number of committed vouchers |
| `status` | `open`, `closing`, `settled` (closed by the keeper) or `reclaimed` (payer reclaimed after expiry) |
| `settleTxHash` | the keeper's close transaction |

### `GET /api/payments/channel/:channelId`

The channel, or 404.

### `GET /api/payments/channel/:channelId/transactions?limit=50&offset=0`

Paid steps on this channel, newest first: `{ id, channelId, from, to, amount (wei), serviceType, stateNonce, createdAt }`.
`to` is the agent that did the work. These are off-chain records; no transaction was sent for them.

### Closing: `POST /api/payments/settle`, then `POST /api/payments/settle/confirm`

1. `POST /api/payments/settle` with `{ "channel_id" }` returns `{ requires_signing: true, channel_id, payer, message }`.
   The message states the amount to pay and the amount to refund.
2. The payer signs the message with `personal_sign` (no gas).
3. `POST /api/payments/settle/confirm` with `{ "channel_id", "signature" }`. The backend checks the signature
   comes from the payer. The keeper then calls `close(channelId, latestCumulativeAmount, latestVoucherSignature)` on-chain;
   the contract pays the payee that amount and refunds the rest to the payer.

The confirm response:

```json
{ "success": true, "data": { "channel_id": "0x...", "status": "settled", "nonce": 2, "close_tx_hash": "0x...", "final_balances": { "0xPayer": "960000000000000", "0xPayee": "40000000000000" } } }
```

If the channel expires first, the payer calls `reclaim(channelId)` on the contract directly (the frontend shows a button).
The backend notices on its next check and marks the channel `reclaimed`.

## Analytics

### `GET /api/analytics/savings`

Usage counts only. Gas comparisons come from the measured benchmark in `benchmarks/`.

```json
{ "success": true, "data": { "totalTransactions": 12, "channels": 3, "closedChannels": 1, "lastUpdated": "..." } }
```

### `GET /api/analytics/transactions?limit=50&offset=0`

Paid steps across all channels, newest first (same shape as the channel transactions above).

## Files

### `POST /api/files/upload`

Multipart form with one field, `file`: a PDF up to 10 MB. Needs `DATABASE_URL`, because the file is stored in Postgres
(returns 503 otherwise). Returns `{ id, filename, size }`. To process it, pass `{ "fileId": "<id>" }` as the input
of a `pdf_loader` step.
