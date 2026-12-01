'use strict';
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const logger = require('./utils/logger');
const store = require('./store');
const { seedDemo } = require('./seed');
const { authenticate } = require('./middleware/auth');
const { AppError } = require('./utils/errors');
const gateway = require('./telephony/gateway');

const authRoutes = require('./routes/auth');
const agentRoutes = require('./routes/agent');
const dataRoutes = require('./routes/data');
const insightRoutes = require('./routes/insights');
const telephonyRoutes = require('./routes/telephony');

const ROOT = path.resolve(__dirname, '..', '..');
const app = express();

if (config.trustProxy) app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

app.use(
  '/api',
  rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Slow down a moment and try again.' } },
  })
);

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    liveCalls: gateway.liveCount(),
    speech: config.sarvam.apiKey ? 'configured' : 'missing',
    llm: config.llm.apiKey ? 'configured' : 'missing',
    uptimeSec: Math.round(process.uptime()),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api', authenticate, agentRoutes);
app.use('/api', authenticate, dataRoutes);
app.use('/api', authenticate, insightRoutes);
app.use('/telephony', telephonyRoutes);

app.use('/app', express.static(path.join(ROOT, 'dashboard'), { index: 'index.html' }));
app.get('/app/*', (req, res) => res.sendFile(path.join(ROOT, 'dashboard', 'index.html')));
app.use('/', express.static(ROOT, { index: 'index.html', extensions: ['html'] }));

app.use((req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'Route not found' } });
});

app.use((err, req, res, next) => {
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: { code: 'too_large', message: 'That file is too large.' } });
  }
  logger.error('unhandled request error', { err: err?.message, path: req.path });
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong on our side.' } });
});

// ── boot ──────────────────────────────────────────────────────────────────
store.calls.closeStale();
if (config.seedDemo) seedDemo();

const server = http.createServer(app);
gateway.attach(server);

server.listen(config.port, () => {
  logger.info('server listening', {
    port: config.port,
    env: config.nodeEnv,
    dashboard: `http://localhost:${config.port}/app`,
    publicUrl: config.publicUrl || '(PUBLIC_URL not set)',
  });
  if (!config.sarvam.apiKey) logger.warn('SARVAM_API_KEY missing — calls will fail');
  if (!config.llm.apiKey) logger.warn('OPENAI_API_KEY missing — calls will fail');
  if (!config.publicUrl) logger.warn('PUBLIC_URL missing — the dashboard cannot show your stream URL');
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  logger.info('shutting down', { signal });
  server.close();
  await gateway.shutdown();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => logger.error('unhandled rejection', { err: String(reason) }));
process.on('uncaughtException', (err) => {
  logger.error('uncaught exception', { err: err.message, stack: err.stack });
  shutdown('uncaughtException');
});

module.exports = { app, server };
