# Deployment checklist

Setup: **Base Sepolia contract** → **Neon** (Postgres) → **Azure App Service** (one Docker container: Node API + Python agents,
image from GitHub Container Registry) → **Vercel** (frontend). Render is documented as an [alternative](#appendix-render-alternative).
Do the steps in order: each one needs something from the one before.

Secrets go **only** into your terminal prompts and the dashboards below, never into the repo. The Docker image contains no
secrets; everything is read from App Service application settings at runtime.

---

## 0. Before you start

- [ ] **Rotate leaked credentials** (they are in public git history):
  - [ ] Revoke the old Gemini key in Google AI Studio and create a new one.
  - [ ] Reset the Neon role password, or create a new Neon project.
- [ ] Install Foundry (`curl -L https://foundry.paradigm.xyz | bash && foundryup`; on Windows use the release zip or WSL).
- [ ] Azure commands below are bash. Run them in **Azure Cloud Shell** (portal → `>_` icon → Bash), which needs nothing installed.
- [ ] Get Base Sepolia ETH from a faucet. You need three addresses:

| Role | What it is | Needs ETH? |
|---|---|---|
| **Deployer** | Any wallet you control; pays gas for one deploy | ~0.001 ETH |
| **Platform wallet (payee)** | Receives what users' vouchers authorize. Fixed in the contract. | no |
| **Keeper** | A **new, gas-only** key the backend uses to submit close transactions. The contract only lets it pay the payee what a user signed, and refund the rest. | ~0.005 ETH |

Create the keeper key fresh. Don't reuse a wallet that holds anything:

```bash
cast wallet new          # prints an address and a private key: keep the key for step 3, fund the address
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

1. Create a project in **AWS Asia Pacific (Singapore)** (`aws-ap-southeast-1`), the same city as the App Service plan (Azure **Southeast Asia**), so database round-trips stay short.
2. **Connection Details** → copy the **pooled** connection string (`postgresql://...neon.tech/neondb?sslmode=require`).
   That's your `DATABASE_URL`. The backend creates and migrates its tables on boot.

Use Neon in production: the latest signed voucher of each channel is stored there. Without a database, a restart
forgets the vouchers, and the platform can't collect for that channel; users can still reclaim their full deposit after expiry.

## 3. Azure App Service (backend + agents)

How it fits together:

- `.github/workflows/deploy-azure.yml` runs on every push to `main` (or manually from the Actions tab).
- It builds the `Dockerfile` and pushes it to `ghcr.io/<owner>/<repo>`, all lowercase, e.g. `ghcr.io/keshabkayal/bitai`.
  Each build is tagged twice: with the commit SHA and with `latest`.
- It then tells the web app to run the image tagged with that commit's SHA.
- Deployment uses the web app's **publish profile**. It works on Azure for Students without creating a service principal
  (many student tenants don't allow app registrations), and needs only one GitHub secret.

The container listens on **8080** (`PORT=8080` in the image). It doesn't use WebSockets.

### 3.1 Build the image once and make the package public

1. Push `main` (or **Actions → Build and deploy API (Azure App Service) → Run workflow**).
   The `build` job pushes the image. The `deploy` job prints "deploy skipped" because Azure isn't set up yet; that's expected.
2. GitHub → your profile → **Packages** → `bitai` → **Package settings** (right sidebar) → **Danger Zone** →
   **Change visibility** → **Public** → type the name to confirm.
   App Service can then pull the image without registry credentials. The image holds no secrets: code and dependencies only.
3. Check that it's pullable anonymously (from any machine with Docker):

   ```bash
   docker logout ghcr.io; docker pull ghcr.io/keshabkayal/bitai:latest
   ```

### 3.2 Create the plan and the web app

```bash
RG=rogue-capital-rg
LOC=southeastasia               # Singapore, next to Neon aws-ap-southeast-1
PLAN=shared-linux-b1            # one plan, shared with DevHive's API
APP=rogue-capital-api           # must be globally unique; also set it as AZURE_WEBAPP_NAME in step 3.4
IMAGE=ghcr.io/keshabkayal/bitai:latest

az account set --subscription "Azure for Students"
az group create --name $RG --location $LOC
az appservice plan create --resource-group $RG --name $PLAN --location $LOC --is-linux --sku B1
az webapp create --resource-group $RG --plan $PLAN --name $APP --container-image-name $IMAGE
```

A web app always runs in its plan's region, so the plan must be in **Southeast Asia**. Azure doesn't move a plan to
another region: if a plan was already created elsewhere (e.g. Central India), create a new one in Southeast Asia and move
DevHive's app to it as well, or the two can't share a plan. Check with
`az appservice plan list --query "[].{name:name, location:location, sku:sku.name}" -o table`.

If the plan already exists in Southeast Asia (created for DevHive), skip `az appservice plan create` and use its name and resource group
in `az webapp create --plan`. A plan in another resource group can be passed by its full resource ID.

Platform settings:

```bash
az webapp config set --resource-group $RG --name $APP \
  --always-on true --web-sockets-enabled false --http20-enabled true \
  --min-tls-version 1.2 --ftps-state Disabled
az webapp config set --resource-group $RG --name $APP --generic-configurations '{"healthCheckPath": "/health"}'
az webapp update --resource-group $RG --name $APP --https-only true
az webapp log config --resource-group $RG --name $APP --docker-container-logging filesystem
```

### 3.3 Application settings

Non-secret settings, from Cloud Shell:

```bash
az webapp config appsettings set --resource-group $RG --name $APP --settings \
  WEBSITES_PORT=8080 \
  WEBSITES_ENABLE_APP_SERVICE_STORAGE=false \
  WEBSITES_CONTAINER_START_TIME_LIMIT=300 \
  NODE_ENV=production \
  DEMO_MODE=true \
  GEMINI_MODEL=gemini-2.5-flash \
  CHAIN_ID=84532 \
  CHAIN_NAME="Base Sepolia" \
  RPC_URL=https://sepolia.base.org \
  PUBLIC_RPC_URL=https://sepolia.base.org \
  EXPLORER_URL=https://sepolia.basescan.org \
  CORS_ORIGINS=http://localhost:5173
```

Enter **secrets in the portal**, not in Cloud Shell, so they don't end up in shell history:
web app → **Settings → Environment variables → App settings → + Add**, once per row, then **Apply**.

| Setting | Value | Where it comes from |
|---|---|---|
| `GOOGLE_API_KEY` | secret | Google AI Studio (the **new** key) |
| `DATABASE_URL` | secret | Neon pooled connection string (step 2) |
| `KEEPER_PRIVATE_KEY` | secret | `cast wallet new` output (step 0), testnet only |
| `ADMIN_TOKEN` | secret | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CHANNEL_CONTRACT_ADDRESS` | public | `forge script` output (step 1) |
| `PLATFORM_WALLET` | public | the payee address you deployed with |
| `SEED_AGENT_WALLETS` | optional | leave unset |
| `CORS_ORIGINS` | public | set above to localhost; change to the Vercel URL in step 5 |

Already set above:

| Setting | Value | Why |
|---|---|---|
| `WEBSITES_PORT` | `8080` | the port the container listens on |
| `WEBSITES_ENABLE_APP_SERVICE_STORAGE` | `false` | no `/home` mount; the app needs no persistent disk |
| `WEBSITES_CONTAINER_START_TIME_LIMIT` | `300` | seconds allowed for gunicorn + Node to start |
| `NODE_ENV`, `DEMO_MODE`, `GEMINI_MODEL` | | runtime behaviour |
| `STEP_TIMEOUT_MS`, `TRIAL_IP_SALT` | optional | step time limit in planned runs (default 60000); key for hashing free-trial IPs (default: `DATABASE_URL`) |
| `CHAIN_*`, `RPC_URL`, `PUBLIC_RPC_URL`, `EXPLORER_URL` | | Base Sepolia |

Don't set `PORT` (the image sets 8080) or `AGENT_SERVER_URL` (the image sets it).
Optional: replace `RPC_URL` with a dedicated Alchemy/Infura Base Sepolia URL. The public endpoint rate-limits.

Saving app settings restarts the app.

### 3.4 Connect GitHub Actions to the web app

**The one secret:** `AZURE_WEBAPP_PUBLISH_PROFILE`.

1. Portal → web app → **Settings → Configuration → General settings** → **SCM Basic Auth Publishing Credentials: On** → **Save**.
   New web apps have this off, and the publish profile needs it. Or from Cloud Shell:

   ```bash
   az resource update --resource-group $RG --namespace Microsoft.Web --resource-type basicPublishingCredentialsPolicies \
     --parent sites/$APP --name scm --set properties.allow=true
   ```
2. Web app → **Overview** → **Download publish profile**. You get an XML file containing deployment credentials.
3. GitHub repo → **Settings → Secrets and variables → Actions**:
   - **Secrets** tab → **New repository secret** → Name `AZURE_WEBAPP_PUBLISH_PROFILE` → paste the **entire** XML → **Add secret**.
   - **Variables** tab → **New repository variable** → Name `AZURE_WEBAPP_NAME` → your `$APP` value.
     The workflow defaults to `rogue-capital-api` when this isn't set.
4. Delete the downloaded XML file. If it ever leaks: web app → **Overview → Reset publish profile**, then update the secret.

### 3.5 Deploy and check

1. **Actions** → latest run → **Re-run all jobs** (or push to `main`). The `deploy` job now updates the web app to `ghcr.io/...:<commit sha>`.
2. Watch the container start: `az webapp log tail --resource-group $RG --name $APP`.
   The first pull takes a minute or two.
3. Check:
   - [ ] `https://<default domain>/health` → `{"status":"ok",...}` (the **Default domain** is on the web app's Overview page)
   - [ ] `https://<default domain>/api/agents` → four agents (translation, summarizer, scraper, pdf_loader)
   - [ ] `https://<default domain>/api/wallet/platform-config` → `"paymentsEnabled": true` and your contract address
   - [ ] Logs show `[Chain] PaymentChannel 0x... | payee ... | keeper ...` with **no** "does not match" warning, and `Keeper job started`
   - [ ] Web app → **Monitoring → Health check** shows the instance as healthy

With **Always On**, the app never sleeps: no cold start, and the keeper's pre-expiry job keeps running.

### 3.6 Budget alert ($20/month)

Portal → **Cost Management + Billing** → **Cost Management** → **Budgets** → **+ Add**:

1. **Scope:** your Azure for Students subscription.
2. **Name** `monthly-20`, **Reset period** Monthly, **Amount** `20`.
3. **Alert conditions:** Actual 50%, Actual 100%, Forecasted 100%. **Alert recipients:** your email. **Create**.

Budgets send alerts; they don't stop resources. An App Service plan bills hourly **while it exists**, even if its apps are
stopped, and both web apps share this plan's cost. Check the B1 price for Southeast Asia in the Azure pricing calculator.

## 4. Vercel (frontend)

1. **Add New → Project** → import the repo.
2. **Root Directory:** `frontend`. Framework preset: **Vite** (build `npm run build`, output `dist`).
3. Environment variable (Production):

| Key | Value |
|---|---|
| `VITE_API_BASE_URL` | `https://<default domain of the web app>` (no trailing slash) |

4. Deploy and note the URL (e.g. `https://<project>.vercel.app`).

`VITE_*` values are baked in at build time: redeploy after changing it. The chain and contract come from the backend at runtime.

## 5. CORS

The API checks origins itself, using `CORS_ORIGINS`. Leave App Service's own **CORS** blade empty.

```bash
az webapp config appsettings set --resource-group $RG --name $APP --settings CORS_ORIGINS=https://<project>.vercel.app
```

Comma-separate several origins (e.g. a custom domain as well). The app restarts on save.

## 6. Smoke test (end to end)

- [ ] `https://<default domain>/health` answers immediately (Always On, no cold start).
- [ ] Open the Vercel URL, connect MetaMask, approve the switch to **Base Sepolia**, sign the login message.
      The browser console shows no CORS errors.
- [ ] Wallet → **Open Channel** → confirm the 0.001 ETH `open()` transaction. The channel appears once it's mined.
- [ ] Run a scraper task on `https://example.com`. MetaMask asks for a **signature** (a "Voucher" with a cumulative amount), not a transaction.
- [ ] Run a second task: the voucher's cumulative amount grows; still no transaction.
- [ ] Wallet → channel → **Sign & Close Channel** → sign the close request (no gas). The keeper's close transaction appears;
      on Basescan it pays the platform wallet the voucher total and refunds the rest to you.
- [ ] Web app → **Restart**, wait for `/health`, and confirm the closed channel is still listed (Neon persistence).
- [ ] Push a small commit to `main`: the workflow deploys it, and `az webapp config container show -g $RG -n $APP`
      (or the Deployment Center) shows the new commit-SHA tag.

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
  money in their last 30 minutes. On App Service with Always On it runs continuously; on a sleeping free host it can miss.
  After expiry the user can reclaim everything not yet claimed, from the channel card.
- **Keep `DATABASE_URL` set in production.** App Service overlaps the old and new container during a restart or
  deploy. With a database both processes read and commit vouchers through it, so nothing is lost. Without one, each
  process has its own memory, and a close handled by the process that didn't record the vouchers settles too little.
- **Test with a separate wallet.** Open channels from an account other than `PLATFORM_WALLET`: the payee paying itself
  gets everything back, so charging can't be seen (the frontend now refuses it).
- Per-IP rate limits: 10 workflow runs and 30 quotes per minute, 5 uploads per minute.
- Admin API (`POST /api/agents/register`, etc.) needs `Authorization: Bearer $ADMIN_TOKEN`. The frontend never calls it.

---

## Appendix: Render (alternative)

If you'd rather not use Azure, the same image runs on Render's free tier (it sleeps when idle, so expect cold starts,
and the keeper job only runs while it's awake).

1. **New → Blueprint** → connect the repo. Render reads `render.yaml` and proposes the free Docker service `rogue-capital-api`.
   Or: **New → Web Service** → Docker, Dockerfile path `./Dockerfile`, health check path `/health`.
2. Set `CHANNEL_CONTRACT_ADDRESS`, `KEEPER_PRIVATE_KEY`, `PLATFORM_WALLET`, `GOOGLE_API_KEY`, `DATABASE_URL`, `ADMIN_TOKEN`,
   `CORS_ORIGINS` (same values and sources as the table in 3.3). The blueprint presets the chain settings, `DEMO_MODE` and
   `GEMINI_MODEL`. Don't set `PORT`: Render injects its own, which overrides the image's 8080.
3. Use `https://<service>.onrender.com` as `VITE_API_BASE_URL` in Vercel and add the Vercel URL to `CORS_ORIGINS`.
4. If you use Render, disable the Azure workflow (Actions → the workflow → **Disable workflow**), or leave the
   `AZURE_WEBAPP_PUBLISH_PROFILE` secret unset so its deploy job is skipped.
