# Deployment checklist

Free-tier setup: **Neon** (Postgres) → **Render** (one Docker service: Node API + Python agents) → **Vercel** (frontend).
Do them in this order: each step needs a URL from the one before.

Secrets go **only** into the dashboards below, never into the repo.

---

## 0. Before you start

- [ ] Merge the deployment branch into `main` (Render and Vercel deploy from `main` by default).
- [ ] **Rotate leaked credentials** (they are in public git history):
  - [ ] Revoke the old Gemini key in Google AI Studio and create a new one.
  - [ ] Reset the Neon role password, or create a new Neon project.
- [ ] Have a **platform wallet** address you control (a fresh MetaMask account is fine). User deposits go here.
- [ ] Get a little Base Sepolia ETH from a faucet for your own test wallet (each channel deposit is 0.001 ETH).

## 1. Neon (database)

1. Create a project (any region; pick one close to your Render region).
2. **Connection Details** → copy the **pooled** connection string (`postgresql://...neon.tech/neondb?sslmode=require`).
   That's your `DATABASE_URL`. The backend creates its tables on first boot.

## 2. Render (backend + agents)

1. **New → Blueprint** → connect the GitHub repo. Render reads `render.yaml` and proposes the service `rogue-capital-api` (free plan, Docker).
   (Or **New → Web Service** → Docker, Dockerfile path `./Dockerfile`, health check path `/health`.)
2. Set the environment variables:

| Key | Value |
|---|---|
| `GOOGLE_API_KEY` | your **new** Gemini key |
| `DATABASE_URL` | Neon pooled connection string |
| `ADMIN_TOKEN` | output of `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `PLATFORM_WALLET` | your platform wallet address (`0x...`) |
| `CORS_ORIGINS` | leave as `http://localhost:5173` for now; set it to the Vercel URL in step 4 |
| `SEED_AGENT_WALLETS` | optional; leave empty |
| `DEMO_MODE` | `true` (preset): labeled, free fallbacks if Gemini quota runs out |
| `NODE_ENV`, `GEMINI_MODEL`, `BASE_SEPOLIA_RPC` | preset by the blueprint |

Don't set `PORT` (Render injects it) or `AGENT_SERVER_URL` (the Dockerfile sets it).

3. Deploy. When it's live, check:
   - [ ] `https://<service>.onrender.com/health` → `{"status":"ok",...}`
   - [ ] `https://<service>.onrender.com/api/agents` → four agents (translation, summarizer, scraper, pdf_loader)
   - [ ] Logs show `Seed check complete` and `Loaded N channels from database`

> Free instances sleep after ~15 minutes idle; the first request after that takes about a minute.
> Open `/health` a minute before a demo.

## 3. Vercel (frontend)

1. **Add New → Project** → import the repo.
2. **Root Directory:** `frontend`. Framework preset: **Vite** (build `npm run build`, output `dist`).
3. Environment variable (Production):

| Key | Value |
|---|---|
| `VITE_API_BASE_URL` | `https://<service>.onrender.com` (no trailing slash) |

4. Deploy and note the URL (e.g. `https://<project>.vercel.app`).

`VITE_*` values are baked in at build time: redeploy after changing it.

## 4. Connect them

- [ ] Render → service → **Environment** → set `CORS_ORIGINS` to your Vercel URL (comma-separate several, e.g. also a custom domain). Save; Render redeploys.

## 5. Smoke test (end to end)

- [ ] Open the Vercel URL, connect MetaMask, approve the switch to **Base Sepolia**, sign the login message.
- [ ] Wallet tab → **Open Channel** → confirm the 0.001 ETH deposit. The channel appears after the deposit confirms (~5–20 s).
- [ ] Run a scraper task on `https://example.com`, then a summarizer workflow. Channel balance drops per task; no MetaMask prompt per task.
- [ ] Wallet tab → **Sign & Close Channel** → sign the final-state message (no gas). Status becomes closed.
- [ ] (Optional) Restart the Render service and confirm the channel is still listed.

## Notes and limits

- Deposits go to `PLATFORM_WALLET` and are **not refunded automatically**: closing a channel records the user-signed final state off-chain. Treat it as a testnet demo.
- Per-IP rate limits: 10 workflow runs per minute, 5 uploads per minute.
- Admin API (`POST /api/agents/register`, etc.) needs `Authorization: Bearer $ADMIN_TOKEN`. The frontend never calls it.
