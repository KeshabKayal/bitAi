# Deployment checklist

Free-tier setup: **Base Sepolia contract** → **Neon** (Postgres) → **Render** (one Docker service: Node API + Python agents) → **Vercel** (frontend).
Do them in this order: each step needs something from the one before.

Secrets go **only** into your terminal prompts and the dashboards below, never into the repo.

---

## 0. Before you start

- [ ] Merge the branch you're deploying into `main` (Render and Vercel deploy from `main` by default).
- [ ] **Rotate leaked credentials** (they are in public git history):
  - [ ] Revoke the old Gemini key in Google AI Studio and create a new one.
  - [ ] Reset the Neon role password, or create a new Neon project.
- [ ] Install Foundry (`curl -L https://foundry.paradigm.xyz | bash && foundryup`; on Windows use the release zip or WSL).
- [ ] Get Base Sepolia ETH from a faucet. You need three addresses:

| Role | What it is | Needs ETH? |
|---|---|---|
| **Deployer** | Any wallet you control; pays gas for one deploy | ~0.001 ETH |
| **Platform wallet (payee)** | Receives what users' vouchers authorize. Fixed in the contract. | no |
| **Keeper** | A **new, gas-only** key the backend uses to submit close transactions. The contract only lets it pay the payee what a user signed, and refund the rest. | ~0.005 ETH |

Create the keeper key fresh. Don't reuse a wallet that holds anything:

```bash
cast wallet new          # prints an address and a private key: keep the key for Render (step 3), fund the address
```

## 1. Contract (Base Sepolia)

Import the deployer into Foundry's encrypted keystore (it prompts for the key and a password; nothing goes into shell history):

```bash
cast wallet import deployer --interactive
```

Deploy:

```bash
cd contracts
forge build
forge test                                   # 25 tests should pass
PAYEE_ADDRESS=0xYourPlatformWallet \
KEEPER_ADDRESS=0xYourKeeperAddress \
forge script script/Deploy.s.sol --rpc-url base_sepolia --account deployer --broadcast
```

Note the printed `PaymentChannel deployed at 0x...`. Check it:

```bash
cast call 0xContract "payee()(address)"  --rpc-url https://sepolia.base.org
cast call 0xContract "keeper()(address)" --rpc-url https://sepolia.base.org
```

Optional, so the contract shows its source on Basescan: add `--verify --etherscan-api-key <your Etherscan key>` to the `forge script` command.

## 2. Neon (database)

1. Create a project (pick a region close to your Render region).
2. **Connection Details** → copy the **pooled** connection string (`postgresql://...neon.tech/neondb?sslmode=require`).
   That's your `DATABASE_URL`. The backend creates and migrates its tables on boot.

Use Neon in production: the latest signed voucher of each channel is stored there. Without a database, a restart
forgets the vouchers, and the platform can't collect for that channel; users can still reclaim their full deposit after expiry.

## 3. Render (backend + agents)

1. **New → Blueprint** → connect the GitHub repo. Render reads `render.yaml` and proposes the service `rogue-capital-api` (free plan, Docker).
   (Or **New → Web Service** → Docker, Dockerfile path `./Dockerfile`, health check path `/health`.)
2. Set the environment variables:

| Key | Value |
|---|---|
| `CHANNEL_CONTRACT_ADDRESS` | the address from step 1 |
| `KEEPER_PRIVATE_KEY` | the keeper key from `cast wallet new` (testnet only) |
| `PLATFORM_WALLET` | the payee address you deployed with (used as a sanity check) |
| `GOOGLE_API_KEY` | your **new** Gemini key |
| `DATABASE_URL` | Neon pooled connection string |
| `ADMIN_TOKEN` | output of `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CORS_ORIGINS` | leave as `http://localhost:5173` for now; set it to the Vercel URL in step 5 |
| `SEED_AGENT_WALLETS` | optional; leave empty |
| `DEMO_MODE` | `true` (preset): labeled, free fallbacks if Gemini quota runs out |
| `CHAIN_ID`, `CHAIN_NAME`, `RPC_URL`, `PUBLIC_RPC_URL`, `EXPLORER_URL`, `NODE_ENV`, `GEMINI_MODEL` | preset by the blueprint for Base Sepolia |

Don't set `PORT` (Render injects it) or `AGENT_SERVER_URL` (the Dockerfile sets it).
Optional: replace `RPC_URL` with a dedicated Alchemy/Infura Base Sepolia URL. The public endpoint rate-limits.

3. Deploy. When it's live, check:
   - [ ] `https://<service>.onrender.com/health` → `{"status":"ok",...}`
   - [ ] `https://<service>.onrender.com/api/agents` → four agents (translation, summarizer, scraper, pdf_loader)
   - [ ] `https://<service>.onrender.com/api/wallet/platform-config` → `"paymentsEnabled": true` and your contract address
   - [ ] Logs show `[Chain] PaymentChannel 0x... | payee ... | keeper ...` with **no** "does not match" warning, and `Keeper job started`

> Free instances sleep after ~15 minutes idle; the first request after that takes about a minute.
> Open `/health` a minute before a demo.

## 4. Vercel (frontend)

1. **Add New → Project** → import the repo.
2. **Root Directory:** `frontend`. Framework preset: **Vite** (build `npm run build`, output `dist`).
3. Environment variable (Production):

| Key | Value |
|---|---|
| `VITE_API_BASE_URL` | `https://<service>.onrender.com` (no trailing slash) |

4. Deploy and note the URL (e.g. `https://<project>.vercel.app`).

`VITE_*` values are baked in at build time: redeploy after changing it. The chain and contract come from the backend at runtime.

## 5. Connect them

- [ ] Render → service → **Environment** → set `CORS_ORIGINS` to your Vercel URL (comma-separate several). Save; Render redeploys.

## 6. Smoke test (end to end)

- [ ] Open the Vercel URL, connect MetaMask, approve the switch to **Base Sepolia**, sign the login message.
- [ ] Wallet → **Open Channel** → confirm the 0.001 ETH `open()` transaction. The channel appears once it's mined.
- [ ] Run a scraper task on `https://example.com`. MetaMask asks for a **signature** (a "Voucher" with a cumulative amount), not a transaction.
- [ ] Run a second task: the voucher's cumulative amount grows; still no transaction.
- [ ] Wallet → channel → **Sign & Close Channel** → sign the close request (no gas). The keeper's close transaction appears;
      on Basescan it pays the platform wallet the voucher total and refunds the rest to you.

## 7. Re-run the gas benchmark on Base Sepolia (optional)

The committed numbers are from Anvil. To measure on Base Sepolia, you need the **keeper key** and a **user test wallet** with
~0.006 ETH (100 payments totalling 0.00275 ETH go to your platform wallet, plus gas). Enter keys at a hidden prompt:

```bash
cd backend
read -rs -p "user test key: " USER_PRIVATE_KEY; echo; export USER_PRIVATE_KEY
read -rs -p "keeper key: " KEEPER_PRIVATE_KEY; echo; export KEEPER_PRIVATE_KEY
RPC_URL=https://sepolia.base.org CHANNEL_CONTRACT_ADDRESS=0xContract npx tsx scripts/benchmark.ts
unset USER_PRIVATE_KEY KEEPER_PRIVATE_KEY
```

It sends 102 transactions (a few minutes) and writes `benchmarks/results-84532.{json,md}`. These include the L1 data fee
Base reports. It also overwrites `frontend/src/data/benchmark.json`, so the UI shows the Base Sepolia measurement.
Commit those files and redeploy Vercel.

## Notes and limits

- **What the keeper can do:** call `claim`/`close` with a payer-signed voucher. The contract checks the signature, rejects
  amounts above the deposit or below what was already claimed, and sends funds only to the fixed payee and the payer.
  A leaked keeper key can't take user funds; replace it by redeploying with a new keeper.
- **Expiry:** channels last 24 h by default (`CHANNEL_DURATION_SECONDS`). The backend's keeper job closes channels that owe
  money in the last 30 minutes, **but only while the instance is awake**; a sleeping free instance can miss it. After expiry
  the user can reclaim everything not yet claimed, from the channel card. That's the user-protection guarantee.
- Per-IP rate limits: 10 workflow runs and 30 quotes per minute, 5 uploads per minute.
- Admin API (`POST /api/agents/register`, etc.) needs `Authorization: Bearer $ADMIN_TOKEN`. The frontend never calls it.
