# Architecture and payment design

This document describes what the code does today. For endpoints see [api-reference.md](api-reference.md);
for deployment see [DEPLOY.md](DEPLOY.md).

## Components

| Component | Code | What it does |
|---|---|---|
| Frontend | `frontend/` (React 19, Vite, TypeScript, Tailwind) | Agent marketplace, workflow builder, wallet and channel UI. Talks to the wallet through `window.ethereum` (MetaMask) with ethers for encoding; no wagmi or RainbowKit. |
| API | `backend/` (Express 5, TypeScript) | Agent registry, workflow orchestration, voucher verification, channel bookkeeping, keeper. |
| Agents | `agents/` (Flask, one process, served by gunicorn) | Four agents behind one `POST /execute` endpoint. |
| Contract | `contracts/` (Solidity 0.8.33, Foundry) | `PaymentChannel.sol`: unidirectional ETH payment channels with EIP-712 vouchers. |
| Database | Neon Postgres (optional) | Agents, channels with their latest voucher, workflow logs, PDF uploads. In-memory when `DATABASE_URL` is unset. |

In production the API and the agent server run in **one Docker container** (`Dockerfile`, `start.sh`). gunicorn listens
only on `127.0.0.1`, and only the Node API is exposed.

### The agents

| Service | Implementation | List price |
|---|---|---|
| `summarizer` | Gemini via LangChain (`GEMINI_MODEL`, default `gemini-2.5-flash`) | $0.03 |
| `translation` | Gemini via LangChain; detects the language, English ↔ Hindi | $0.05 |
| `scraper` | `safe_fetch.py` + BeautifulSoup. Blocks private, loopback and link-local IPs after DNS resolution and pins the connection to the vetted IP. http(s) on ports 80/443 only; 3 redirects (each re-checked), 2 MB, 20 s total. | $0.02 |
| `pdf_loader` | pypdf on a PDF uploaded through `/api/files/upload` (stored in Postgres) | $0.01 |

These four are seeded into the registry on every boot. The registry supports more agents per service type: the
orchestrator picks the cheapest, then the highest reputation, and gives +10 reputation per successful step.

## Request flow

```
User ──(1) open(): deposit, one on-chain tx──────────────────────────▶ PaymentChannel
 │                                                                        ▲
 │──(2) quote ───────▶ API: plan steps, price them, build voucher         │
 │◀── typed data ────                                                     │
 │──(3) signTypedData in wallet (no gas)                                  │
 │──(4) workflow + voucher ─▶ API: verify voucher ─▶ agents ─▶ commit      │
 │                                                                        │
 │──(5) personal_sign close request ─▶ API ─▶ keeper: close(latest) ──────┘
                                       pays payee the voucher total, refunds the rest
```

1. **Open.** The user calls `open(duration)` with a deposit (the UI uses 0.001 ETH and 24 h). Then
   `POST /api/wallet/:address/fund-channel` registers it from the `ChannelOpened` event and the contract state.
2. **Quote.** The API plans the workflow (which agent per step), converts list prices to wei, and returns
   `cumulativeAmount = alreadyCommitted + price` as EIP-712 typed data.
3. **Sign.** Before calling `eth_signTypedData_v4`, the frontend (`frontend/src/services/channel.ts`) checks:
   - the domain, chain, contract and channel are the expected ones;
   - the increment equals the sum of the listed step prices.
   This stops a misbehaving server from getting a signature for more than the user is shown.
4. **Run.** The API verifies the voucher before any agent runs, then runs the steps, passing each step's output to the
   next. It commits the voucher only when every step succeeded with a real result. Failures and demo-mode
   fallbacks are free: the voucher is thrown away and never reaches the chain.
5. **Close.** The user signs a plain-text close request (no gas). The keeper submits the latest committed voucher with
   `close()`, which pays the payee and refunds the remainder in the same transaction. If nobody closes before expiry,
   the user calls `reclaim()` and gets back everything not already claimed.

### Goals

The Goal tab adds a step before (2): `GoalService` asks the planner for a plan, `PlannerService` checks it in code, and the
approved plan is stored server-side. Its quote, voucher and charge go through the same code as a workflow
(`OrchestratorService.runPaid`); only the step runner differs (`PlanExecutor`: parallel steps, timeout, retry, fallback).
`RunStore` saves each run's outputs as they arrive, so a run survives the browser disconnecting. It doesn't survive the
server process: a redeploy in the middle ends the run without committing its voucher.
The README's "How a goal runs" and the [API reference](api-reference.md#goals) have the details.

The free trial (`GuestTrialService`) shares the planner and the step runner but not the payment code.

## The contract

`contracts/src/PaymentChannel.sol` keeps one `Channel { payer, expiresAt, closed, deposit, claimed }` per id.
`payee` and `keeper` are fixed at deployment.

| Function | Who | Effect |
|---|---|---|
| `open(duration)` payable | anyone | New channel; `duration` between 10 minutes and 30 days. |
| `claim(id, amount, sig)` | keeper, before expiry | Pays `amount - claimed` to the payee; channel stays open. Requires `amount > claimed`. |
| `close(id, amount, sig)` | keeper, before expiry | Pays `amount - claimed` to the payee, refunds `deposit - amount` to the payer, closes. A signature is needed only if `amount > claimed`. |
| `reclaim(id)` | payer, after expiry | Refunds `deposit - claimed` to the payer, closes. |
| `withdrawRefund()` | anyone with a parked refund | Refunds to a payer contract that rejects ETH are parked instead of blocking the close. |

The voucher is `Voucher(bytes32 channelId, uint256 cumulativeAmount)`, under the domain
`RogueCapitalPaymentChannel` / version `1` / chain id / contract address. The amount is cumulative, so the newest
voucher replaces all earlier ones, and only one signature ever needs to reach the chain.

Every value transfer passes these checks:

- **Signature:** must recover to the channel's payer (65 bytes, `v` 27/28, low-`s` only). A signature for another
  channel, contract or chain doesn't verify.
- **Latest voucher only:** `claim` rejects `amount <= claimed`, and `close` rejects `amount < claimed`.
- **No overspend:** `amount > deposit` reverts.
- **Timeout:** the keeper can't act after `expiresAt`; the payer can't reclaim before it.
- **Bounded keeper:** funds only ever go to the fixed payee or the channel's payer. The payee never receives more than
  the highest amount the payer signed. A leaked keeper key can't take user funds.

`contracts/test/PaymentChannel.t.sol` has 25 tests:

- valid close (single voucher, latest of 100, after a claim, zero amount);
- stale vouchers;
- bad, foreign-channel and malleable signatures;
- overspend;
- timeout refund;
- keeper bounds, plus fuzz tests (1,000 runs) that the payee never exceeds the signed amount and that funds are conserved.

## Backend payment logic

- **`ChannelService`** (`backend/src/services/ChannelService.ts`) tracks each channel's deposit, expiry, committed
  cumulative amount and the payer's signature for it, and persists them to `payment_channels`. Signatures are never
  logged.
- **Verification** (`verifyVoucher`):
  - re-derives the exact expected cumulative amount;
  - normalizes the signature and rejects high-`s`;
  - recovers the EIP-712 signer and compares it to the payer.
- **Concurrency:** a per-channel lock allows one paid run at a time, so two runs can't both sign for the same next total.
- **Keeper** (`backend/src/chain/paymentChannel.ts`): an ethers wallet built from `KEEPER_PRIVATE_KEY`. On boot the API
  checks that the configured payee and keeper match the deployed contract. A background job closes channels that owe
  money within 30 minutes of expiry, and marks channels the payer reclaimed. The job only runs while the process is awake.
- **Revenue share** (`RevenueShareService` in `backend/src/services/PaymentService.ts`): splits each run's list price between participating agents by contribution
  (service complexity, duration, output size). The split is returned and logged; on-chain, everything goes to the single
  payee.

## Why a channel: measured gas

`backend/scripts/benchmark.ts` sends 100 task payments both ways and sums `gasUsed` from receipts
(results in [`benchmarks/results.md`](../benchmarks/results.md)). On Anvil:

| | Transactions | Gas |
|---|---:|---:|
| 100 individual ETH transfers | 100 | 2,100,000 |
| 1 channel: open + 100 vouchers + close | 2 | 162,962 |

That's 92.2% less gas, and the channel breaks even at 8 payments. The baseline is the cheapest possible on-chain
payment, so payments through a contract would save more. On Base, every transaction also pays an L1 data fee that
depends on Ethereum gas prices, so ETH or dollar figures are estimates; gas units are the stable comparison.
`docs/DEPLOY.md` shows how to re-run the benchmark on Base Sepolia.

## Limits

- **Single payee.** Agents are paid nothing on-chain; per-agent payouts are future work.
- **The keeper must be awake to collect.** If it isn't, the user reclaims the full unclaimed deposit after expiry.
  That protects the user, at the platform's expense.
- **Vouchers live in Postgres.** The database row is the source of truth: every quote, voucher commit, close and channel
  read starts from it. A voucher is committed with a compare-and-set on the amount it extends, and a close first claims
  the row at the amount the payer signed for, so several backend processes (a restart or redeploy overlapping the old
  container, or more than one instance) can share one database and the close always settles the latest voucher.
  Without `DATABASE_URL` state is in memory: run exactly one process, and a restart loses the vouchers, so the platform
  can't collect for those channels (users can still reclaim).
- **Trial and plan limits.** Both are daily and atomic in Postgres. The 100 plans are shared by everybody, so one busy
  visitor (10 a minute per IP) can use them up; paid workflows from the workflow builder are not affected.
- **Fallback agents** help only if another registered agent offers the same service. The four seeded agents are one per
  service, all served by the same Python process.
- **Testnet only.** There's been no audit; the keeper key is a plain environment variable.
