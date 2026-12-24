import express from 'express';
import cors from 'cors';
import { config } from './config';
import { rateLimit } from './middleware/rateLimit';

// Import routes
import agentsRouter from './routes/agents';
import paymentsRouter from './routes/payments';
import analyticsRouter from './routes/analytics';
import orchestratorRouter from './routes/orchestrator';
import walletRouter from './routes/wallet';

// Import database service
import { initDatabase } from './services/DatabaseService';
import { ChannelService } from './services/ChannelService';
import { checkChannelSetup } from './chain/paymentChannel';
import { AgentService } from './services/AgentService';

const app = express();

// Behind Render's proxy: trust the first hop so req.ip is the client IP (rate limiting)
app.set('trust proxy', 1);

// Only the configured frontend origins may call the API from a browser
app.use(cors({
  origin: (origin, cb) => {
    // Non-browser clients (curl, server-to-server) send no Origin header
    if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
app.use(express.json({ limit: '1mb' }));

// Endpoints that spend money (Gemini) or storage (uploads) are rate limited per IP
app.use('/api/orchestrator/workflow', rateLimit({ windowMs: 60_000, max: 10 }));
app.use('/api/orchestrator/quote', rateLimit({ windowMs: 60_000, max: 30 }));
app.use('/api/orchestrator/plan', rateLimit({ windowMs: 60_000, max: 10 }));
app.use('/api/orchestrator/plans/run', rateLimit({ windowMs: 60_000, max: 10 }));
app.use('/api/orchestrator/plans/runs', rateLimit({ windowMs: 60_000, max: 60 })); // polled by a returning user
app.post(['/api/orchestrator/plans/remove-step', '/api/orchestrator/plans/approve'], rateLimit({ windowMs: 60_000, max: 30 }));
app.use('/api/orchestrator/trial', rateLimit({ windowMs: 60_000, max: 20 }));
app.use('/api/files', rateLimit({ windowMs: 60_000, max: 5 }));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
import filesRouter from './routes/files';

// API Routes
app.use('/api/agents', agentsRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/orchestrator', orchestratorRouter);
app.use('/api/wallet', walletRouter);
app.use('/api/files', filesRouter);


// Start server with async initialization
async function startServer() {
  // Initialize database if configured
  if (config.databaseUrl || config.enableDatabase) {
    console.log('[Database] Initializing schema...');
    try {
      await initDatabase();
    } catch (error) {
      console.error('[Database] Failed to initialize:', error);
      console.log('[Server] Continuing without database...');
    }
  } else {
    console.log('[Database] No DATABASE_URL configured - running in memory mode');
  }

  // Restore persisted channels (no-op in memory mode)
  try {
    await ChannelService.loadFromDatabase();
  } catch (error) {
    console.error('[Channel] Failed to load channels from database:', error);
  }

  // Register the agents the Python server implements, so the marketplace is never empty
  await AgentService.seedCatalog();

  // Payment channel contract: sanity-check config and start the keeper's expiry job
  await checkChannelSetup();
  ChannelService.startKeeperJob();

  app.listen(config.port, () => {
    console.log(`
  ================================================
    AgentSwarm Backend Server
  ================================================
  
    Environment: ${config.nodeEnv}
    Port: ${config.port}
    Database: ${config.databaseUrl ? 'Neon (connected)' : 'In-memory'}
    Demo mode: ${config.demoMode ? 'on (Gemini outages get labeled fallbacks)' : 'off'}
    CORS origins: ${config.corsOrigins.join(', ')}

  Available endpoints:
    - GET  /health
    - GET  /api/agents
    - GET  /api/agents/:wallet
    - POST /api/agents/register          (admin)
    - POST /api/wallet/:address/fund-channel
    - POST /api/orchestrator/plan
    - POST /api/orchestrator/plans/{remove-step,approve,run}
    - GET  /api/orchestrator/plans/runs/:id
    - GET/POST /api/orchestrator/trial   (free trial)
    - POST /api/orchestrator/quote
    - POST /api/orchestrator/workflow
    - POST /api/payments/settle
    - POST /api/payments/settle/confirm
    - GET  /api/analytics/savings
    - GET  /api/analytics/transactions
  
  ================================================
  `);
  });
}

startServer();

export default app;
