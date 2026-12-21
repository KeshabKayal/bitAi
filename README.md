# Rogue Capital

**An AI agent marketplace where every task is paid through an on-chain payment channel: one deposit, a gas-free signed voucher per task, one transaction to settle.**

Users pick AI agents (summarize, translate, scrape a page, read a PDF) or chain them into workflows. Instead of sending
a transaction per task, they open a payment channel once and sign an EIP-712 voucher for each run. The backend checks
the voucher before any agent does work. Closing the channel pays the platform the latest voucher and refunds the rest
in a single transaction. In the benchmark, 100 task payments use **92% less gas** than 100 transfers.

- **Live demo:** _coming soon_ <!-- https://<project>.vercel.app -->
- **Demo video:** _coming soon_ <!-- https://youtu.be/... -->

> Started at ETHGlobal HackMoney, then rebuilt: payments now go through a tested Solidity contract on Base Sepolia (see [History](#history)).

---

## What it does

- **Agent marketplace.** Four agents run in one Python service: a Gemini summarizer, a Gemini English ↔ Hindi
  translator, an SSRF-hardened web scraper, and a PDF text extractor. The registry can hold more agents per service;
  the orchestrator routes each step to the cheapest one, breaking ties by reputation.
- **Workflows.** Up to 5 steps; each step's output feeds the next (for example scrape → summarize → translate).
- **Payment channels.** `PaymentChannel.sol` holds the deposit. Each run is paid with a cumulative EIP-712 voucher signed in
  the user's wallet: no transaction, no gas. The backend verifies the signature, amount and channel before running agents,
  and keeps the voucher only if the run succeeds.
- **Settlement.** A gas-only keeper submits the latest voucher with `close()`. The contract pays exactly that amount and
  refunds the rest. If the channel is never closed, the user reclaims their unspent deposit after it expires.
- **Honest demo mode.** If Gemini is down or out of quota, the summarizer and translator can return a clearly labeled
  fallback. Those runs are shown with a badge and never charged.

## Architecture

```mermaid
flowchart LR
    U["User wallet<br/>(MetaMask)"]
    subgraph FE["Frontend (React + Vite, Vercel)"]
        UI["Workflow builder<br/>Agent cards"]
    end
    subgraph BE["Backend (Express, Azure App Service)"]
        Q["Quote: route each step<br/>to cheapest agent, price it"]
        V["Verify EIP-712 voucher<br/>signer, amount, deposit"]
        O["Orchestrator<br/>run steps, chain outputs"]
        AG["Aggregate results<br/>commit voucher on success"]
        K["Keeper"]
    end
    subgraph PY["Agents (Flask + gunicorn, same container)"]
        S1["summarizer"]
        S2["translation"]
        S3["scraper"]
        S4["pdf_loader"]
    end
    subgraph CH["Base Sepolia"]
        PC["PaymentChannel.sol"]
    end

    U -- "1 open(): deposit (1 tx)" --> PC
    UI -- "2 quote" --> Q
    Q -- "typed data" --> UI
    U -- "3 sign voucher (no gas)" --> UI
    UI -- "4 workflow + voucher" --> V
    V --> O
    O --> S1 & S2 & S3 & S4
    S1 & S2 & S3 & S4 --> AG
    AG -- "results" --> UI
    U -- "5 sign close request (no gas)" --> K
    K -- "close(latest voucher) (1 tx)" --> PC
    PC -- "pays platform, refunds user" --> U
```

Steps 2–4 repeat for every task without touching the chain. Only steps 1 and 5 are transactions.

## How the channel cuts on-chain transactions

Paying per task on-chain means one transaction per task. With the channel, a session is **two transactions** however many
tasks it covers. Each voucher carries the **cumulative** amount, so the newest one supersedes all earlier ones, and
only that one goes on-chain.

Measured by [`backend/scripts/benchmark.ts`](backend/scripts/benchmark.ts) (gas used, from receipts), 100 task payments:

| | On-chain transactions | Gas used |
|---|---:|---:|
| (a) 100 individual ETH transfers | 100 | 2,100,000 |
| (b) channel: open + 100 vouchers + close | 2 | 162,962 |

That's **92.2% less gas**, and the channel breaks even at 8 payments. Full results and caveats are in
[`benchmarks/results.md`](benchmarks/results.md). These numbers are from a local Anvil chain. The baseline is the cheapest possible payment (a plain
transfer). On Base, every transaction also pays an L1 data fee that varies with Ethereum gas prices, so gas units are
the reliable comparison and any dollar figure is an estimate.

## The contract's guarantees

`contracts/src/PaymentChannel.sol`, with 25 Foundry tests including fuzzing:

- Funds move only on a valid payer signature over `Voucher(channelId, cumulativeAmount)`, bound to this chain and contract.
  Malleable (high-s) signatures are rejected.
- The amount can never exceed the deposit.
- Only the latest voucher counts: an amount at or below what was already claimed is rejected.
- The keeper can pay the platform at most what the user signed; every other wei goes back to the user. A leaked keeper
  key can't take user funds.
- After expiry the keeper is locked out, and the user can reclaim everything not yet claimed.

## Tech stack

| Layer | Tech |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind, framer-motion; wallet via `window.ethereum` + ethers v6 |
| Backend | Node 22, Express 5, TypeScript, ethers v6, Neon Postgres (optional; in-memory without it) |
| Agents | Python 3.12, Flask + gunicorn, LangChain + Gemini, BeautifulSoup, pypdf |
| Contract | Solidity 0.8.33, Foundry (forge, anvil, cast) |
| Hosting | Vercel (frontend); Azure App Service B1 (one Docker container: API + agents), built and deployed by GitHub Actions via ghcr.io; Neon free tier |

## Repository layout

```
frontend/   React app (services/channel.ts = wallet + voucher logic)
backend/    Express API (services/, routes/, chain/), scripts/ (benchmark, e2e)
agents/     Flask agent server + four agents, SSRF-safe fetcher
contracts/  PaymentChannel.sol, Foundry tests, deploy script
benchmarks/ Measured gas results
docs/       API reference, architecture, deployment checklist
```

## Local setup

Prerequisites: Node 22+, Python 3.12, [Foundry](https://book.getfoundry.sh/getting-started/installation), and MetaMask
for the UI. A Gemini API key is optional: without one, the summarizer and translator use labeled demo fallbacks when
`DEMO_MODE=true`, and the scraper works anyway.

**1. Local chain and contract**

```bash
anvil                                   # terminal 1: prints 10 funded test accounts and their keys
cd contracts && forge test              # 25 tests
PAYEE_ADDRESS=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
KEEPER_ADDRESS=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC \
forge script script/Deploy.s.sol --rpc-url anvil --broadcast \
  --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
```

The payee and keeper are Anvil test accounts #1 and #2. On a fresh Anvil the contract lands at
`0x5FbDB2315678afecb367f032d93F642f64180aa3`.

**2. Agents**

```bash
cd agents
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt -c constraints.txt     # exact versions of the deployed image
cp .env.example .env                                 # optional: GOOGLE_API_KEY
python agent_server.py                               # 127.0.0.1:5001
```

Agent unit tests: `python -m unittest discover -s tests`. Without a key, `python tests/fake_gemini_server.py`
serves the agents with a stub model instead of Gemini (test only), so paid multi-step runs can be checked end to end.

**3. Backend**

```bash
cd backend && npm install && cp .env.example .env
```

In `backend/.env`, for Anvil:

```
CHAIN_ID=31337
CHAIN_NAME=Anvil
RPC_URL=http://127.0.0.1:8545
PUBLIC_RPC_URL=http://127.0.0.1:8545
EXPLORER_URL=
CHANNEL_CONTRACT_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3
PLATFORM_WALLET=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
KEEPER_PRIVATE_KEY=<private key of Anvil account #2, from the anvil output>
DEMO_MODE=true
```

```bash
npm run dev                             # http://localhost:5000
npm test                                # unit tests (pricing: every paid task raises the voucher)
npx tsx scripts/e2e-anvil.ts            # optional: full paid flow without a browser (15 checks)
```

Optional: two backends sharing one Postgres, with runs and the close split between them (18 checks). It needs a
throwaway database; the command is in the header of `backend/scripts/e2e-multi-instance.ts`. `DATABASE_DRIVER=pg`
lets the backend use any Postgres instead of Neon.

**4. Frontend**

```bash
cd frontend && npm install && cp .env.example .env && npm run dev   # http://localhost:5173
```

In MetaMask, import one of Anvil's test accounts (not #1 or #2). When you connect, the site asks MetaMask to add and
switch to the Anvil network. Then: Wallet → Open Channel → run tasks (signature prompts only) → Sign & Close.

**Gas benchmark:** with Anvil running, run `cd backend && npx tsx scripts/benchmark.ts`. Results go to `benchmarks/`
and `frontend/src/data/benchmark.json`.

## Deployment

See [docs/DEPLOY.md](docs/DEPLOY.md): deploy the contract to Base Sepolia, then Neon → Azure App Service → Vercel
(Render is documented as an alternative). Every push to `main` builds the image, pushes it to GitHub Container Registry
and deploys it (`.github/workflows/deploy-azure.yml`). The checklist lists
every dashboard setting and how to re-run the benchmark on Base Sepolia.

## Documentation

- [docs/api-reference.md](docs/api-reference.md): every endpoint, with request and response shapes
- [docs/core.md](docs/core.md): architecture, contract invariants, verification, limits
- [frontend/API_INTEGRATION.md](frontend/API_INTEGRATION.md): how the UI signs and pays
- [benchmarks/results.md](benchmarks/results.md): measured gas

## Future work

- **Per-agent payouts.** Today the platform is the single payee, and the per-agent revenue split is computed but not
  paid. A multi-payee voucher (or platform payouts) would pay agent operators directly.
- **Stablecoin channels.** ERC-20 (USDC) deposits instead of ETH, so prices don't move with ETH.
- **A redundant keeper.** The keeper's pre-expiry close runs inside the API process; if that process is down near a
  channel's expiry, the platform can miss collecting (users are unaffected: they reclaim).
- **Audit and key management.** The contract is unaudited, and the keeper key is an environment variable (testnet only).

## History

The HackMoney version used Yellow Network's Nitrolite SDK, but only to exchange messages with Yellow's sandbox; balances
were tracked off-chain and nothing settled on-chain. That integration was removed and replaced with the
`PaymentChannel` contract above. Other changes since the hackathon:

- Settlement is signed by the user's wallet. Server-side signing and every `private_key` request field are gone.
- Admin-protected agent registration.
- An SSRF-guarded scraper.
- Labeled demo fallbacks instead of silent mocks.
- A single Docker deployment.
