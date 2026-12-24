import dotenv from 'dotenv';

dotenv.config();

export const config = {
    // Server
    port: parseInt(process.env.PORT || '5000', 10),
    nodeEnv: process.env.NODE_ENV || 'development',

    // Comma-separated browser origins allowed by CORS (your Vercel URL in production)
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),

    // Bearer token for admin-only routes (agent registration, reputation, deactivation).
    // Admin routes are disabled when unset.
    adminToken: process.env.ADMIN_TOKEN || '',

    // Python agent server (gunicorn on localhost inside the same container)
    agentServerUrl: process.env.AGENT_SERVER_URL || 'http://127.0.0.1:5001',

    // Key for hashing guest-trial IPs (falls back to the database URL, which is already secret)
    trialIpSalt: process.env.TRIAL_IP_SALT || process.env.DATABASE_URL || '',

    // Longest one attempt of a planned step may take
    stepTimeoutMs: parseInt(process.env.STEP_TIMEOUT_MS || '60000', 10),

    // When true, a Gemini outage on summarizer/translation returns a flagged, free
    // fallback response instead of an error. Never used for any other failure.
    demoMode: process.env.DEMO_MODE === 'true',

    // Chain the PaymentChannel contract lives on (Base Sepolia by default; Anvil for local dev)
    chain: {
        id: parseInt(process.env.CHAIN_ID || '84532', 10),
        name: process.env.CHAIN_NAME || 'Base Sepolia',
        rpcUrl: process.env.RPC_URL || process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org',
        // Public RPC the browser wallet should use (Anvil: http://127.0.0.1:8545)
        publicRpcUrl: process.env.PUBLIC_RPC_URL || process.env.RPC_URL || 'https://sepolia.base.org',
        explorer: process.env.EXPLORER_URL ?? 'https://sepolia.basescan.org',
    },

    // Deployed contracts/src/PaymentChannel.sol. Payments are disabled when unset.
    channelContract: process.env.CHANNEL_CONTRACT_ADDRESS || '',

    // Gas-only key that submits payer-signed vouchers (contract keeper). Never logged.
    keeperPrivateKey: process.env.KEEPER_PRIVATE_KEY || '',

    // Default channel lifetime the frontend requests (seconds)
    channelDurationSeconds: parseInt(process.env.CHANNEL_DURATION_SECONDS || '86400', 10),

    // Task price conversion: $1 of list price = WEI_PER_USD wei (default 0.001 ETH)
    weiPerUsd: BigInt(process.env.WEI_PER_USD || '1000000000000000'),

    // Platform wallet = the contract's payee. Used to sanity-check the deployment.
    platformWallet: process.env.PLATFORM_WALLET || '',

    // Neon Postgres (serverless HTTP driver). Unset = in-memory mode.
    databaseUrl: process.env.DATABASE_URL || '',
    enableDatabase: !!process.env.DATABASE_URL,
    // 'neon' (default, serverless HTTP driver) or 'pg' (plain Postgres, e.g. a local Docker database)
    databaseDriver: process.env.DATABASE_DRIVER === 'pg' ? 'pg' : 'neon',
};

