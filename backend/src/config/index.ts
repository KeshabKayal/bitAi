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

    // Yellow Network (ClearNode)
    yellowWsUrl: process.env.YELLOW_WS_URL || 'wss://clearnet-sandbox.yellow.com/ws',

    // Bearer token for admin-only routes (agent registration, reputation, deactivation).
    // Admin routes are disabled when unset.
    adminToken: process.env.ADMIN_TOKEN || '',

    // Python agent server (gunicorn on localhost inside the same container)
    agentServerUrl: process.env.AGENT_SERVER_URL || 'http://127.0.0.1:5001',

    // When true, a Gemini outage on summarizer/translation returns a flagged, free
    // fallback response instead of an error. Never used for any other failure.
    demoMode: process.env.DEMO_MODE === 'true',

    // Base Sepolia Testnet (for on-chain settlement)
    baseSepolia: {
        rpcUrl: process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org',
        chainId: parseInt(process.env.BASE_SEPOLIA_CHAIN_ID || '84532', 10),
        explorer: process.env.BASE_SEPOLIA_EXPLORER || 'https://sepolia.basescan.org',
    },

    // Token Contract on Base Sepolia (deprecated - using native ETH)
    usdcContract: process.env.USDC_CONTRACT_ADDRESS || '0x036CbD53842c5426634e7929541eC2318f3dCF7e',

    // Platform wallet (receives client deposits). Must be an address you control:
    // if unset, deposits are disabled rather than sent to a burn address.
    platformWallet: process.env.PLATFORM_WALLET || '',

    // Database (Neon Serverless or PostgreSQL)
    databaseUrl: process.env.DATABASE_URL || '',
    dbHost: process.env.DB_HOST || 'localhost',
    dbPort: parseInt(process.env.DB_PORT || '5432', 10),
    dbName: process.env.DB_NAME || 'agentswarm',
    dbUser: process.env.DB_USER || 'postgres',
    dbPassword: process.env.DB_PASSWORD || '',
    enableDatabase: process.env.ENABLE_DATABASE === 'true' || !!process.env.DATABASE_URL,
};

