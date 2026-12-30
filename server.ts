import './server/env.ts';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { buildAllowedOrigins, resolveTrustProxySetting } from './server/auth.ts';
import { getDbMode, stopMaintenancePruning } from './server/db.ts';
import { logError, logInfo, requestIdMiddleware } from './server/logger.ts';
import { getServerMetricsSnapshot } from './server/metrics.ts';
import {
  apiLimiter,
  createCorsMiddleware,
  createCsrfMiddleware,
  createEnsureDbInit,
  createHelmetMiddleware,
  jsonErrorHandler,
} from './server/middleware.ts';
import { attachMultiplayerWebSocket, closeMultiplayerWebSocket } from './server/rooms.ts';
import { createAuthRouter } from './server/routes/auth.ts';
import { createGarageRouter } from './server/routes/garage.ts';
import { createRunsRouter } from './server/routes/runs.ts';

const isProduction = process.env.NODE_ENV === 'production';
const rawPort = isProduction ? process.env.PORT : process.env.DEFAULT_APP_PORT;
const parsedPort = Number(rawPort || 3000);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', resolveTrustProxySetting());

  const allowedOrigins = buildAllowedOrigins();
  app.use(createHelmetMiddleware(isProduction, allowedOrigins));
  app.use(createCorsMiddleware(allowedOrigins));
  app.use(requestIdMiddleware);

  const ensureDbInit = createEnsureDbInit();
  void ensureDbInit();

  app.get('/api/health', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const configuredSecret = process.env.METRICS_SECRET;
    let includeDetails = false;
    if (configuredSecret && configuredSecret.length > 0) {
      const authHeader = req.headers.authorization;
      const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
      const metricsKeyHeader = req.headers['x-metrics-key'];
      const metricsKey =
        typeof metricsKeyHeader === 'string' ? metricsKeyHeader.trim() : '';
      const candidate = metricsKey || bearerToken;
      if (candidate.length > 0) {
        const expectedBuf = Buffer.from(configuredSecret, 'utf8');
        const providedBuf = Buffer.from(candidate, 'utf8');
        if (
          providedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(providedBuf, expectedBuf)
        ) {
          includeDetails = true;
        }
      }
    }

    const body: {
      status: 'ok';
      uptimeSec: number;
      dbMode?: ReturnType<typeof getDbMode>;
      metrics?: ReturnType<typeof getServerMetricsSnapshot>;
    } = {
      status: 'ok',
      uptimeSec: Math.floor(process.uptime()),
    };
    if (includeDetails) {
      body.dbMode = getDbMode();
      body.metrics = getServerMetricsSnapshot();
    }
    res.json(body);
  });

  app.use('/api', async (_req, res, next) => {
    const ready = await ensureDbInit();
    if (!ready) {
      res.status(503).json({
        error: 'Database unavailable. Please try again shortly.',
        code: 'DB_UNAVAILABLE',
      });
      return;
    }
    next();
  });

  app.use('/api', apiLimiter);

  app.use('/api', createCsrfMiddleware(allowedOrigins));
  app.use(express.json({ limit: '256kb' }));

  app.use('/api', createAuthRouter());
  app.use('/api', createGarageRouter());
  app.use('/api', createRunsRouter());

  const server = http.createServer(app);
  attachMultiplayerWebSocket(server);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexPath = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.use((req, res) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found.' });
        return;
      }
      if (req.path === '/ws' || req.path.startsWith('/ws/')) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      if ((req.method !== 'GET' && req.method !== 'HEAD') || path.posix.extname(req.path)) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      res.status(200).sendFile(indexPath);
    });
  }

  app.use(jsonErrorHandler);

  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    logInfo('server_listening', { port: PORT });
  });

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo('server_shutdown', { signal, exitCode });
    stopMaintenancePruning();
    closeMultiplayerWebSocket();
    server.close(() => {
      process.exit(exitCode);
    });
    setTimeout(() => process.exit(exitCode), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('uncaughtException', (err) => {
    logError('uncaught_exception', { err });
    shutdown('uncaughtException', 1);
  });
}

process.on('unhandledRejection', (reason) => {
  logError('unhandled_rejection', { reason });
});

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
