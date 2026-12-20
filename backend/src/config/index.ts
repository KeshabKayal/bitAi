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

    // When true, a Gemini outage on summarizer/translation returns a flagged, free
    // fallback response instead of an error. Never used for any other failure.
    demoMode: process.env.DEMO_MODE === 'true',

    // Base Sepolia testnet (deposit verification)
    baseSepolia: {
        rpcUrl: process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org',
        chainId: parseInt(process.env.BASE_SEPOLIA_CHAIN_ID || '84532', 10),
        explorer: process.env.BASE_SEPOLIA_EXPLORER || 'https://sepolia.basescan.org',
    },

    // Platform wallet (receives client deposits). Must be an address you control:
    // if unset, deposits are disabled rather than sent to a burn address.
    platformWallet: process.env.PLATFORM_WALLET || '',

    // Neon Postgres (serverless HTTP driver). Unset = in-memory mode.
    databaseUrl: process.env.DATABASE_URL || '',
    enableDatabase: !!process.env.DATABASE_URL,
};

