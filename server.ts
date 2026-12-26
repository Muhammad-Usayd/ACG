import './server/env.ts';
import cors from 'cors';
import express from 'express';
import http from 'http';
import path from 'path';
import {
  AuthenticatedRequest,
  clearSessionCookie,
  createPersistentSession,
  extractSessionCookie,
  hashPassword,
  optionalAuth,
  requireAuth,
  revokeSessionId,
  setSessionCookie,
  signAuthToken,
  validatePassword,
  validateUsername,
  verifyCookieCsrf,
  verifyPassword,
} from './server/auth.ts';
import {
  createUser,
  deleteSessionByHash,
  deleteUserSessions,
  findUserById,
  findUserByUsernameLower,
  getFullUserPayload,
  getLeaderboardData,
  getTopGhostReplay,
  initDb,
  insertScore,
  purchaseUserUpgrade,
  saveUserGarageCosmetics,
  settleUserRun,
  unlockUserCar,
  updateUserProfile,
} from './server/db.ts';
import { attachMultiplayerWebSocket, roomExists } from './server/rooms.ts';
import { isValidAvatarValue } from './src/game/avatars.ts';
import {
  GhostSample,
  SoloGameMode,
  UpgradeKey,
  VALID_GAME_MODES,
  sanitizeGarageState,
  sanitizeGhostSamples,
} from './src/game/progression.ts';
import { CAR_CLASSES, CarCustomization, VALID_CAR_IDS } from './src/game/vehicles.ts';

const isProduction = process.env.NODE_ENV === 'production';
const rawPort = isProduction ? process.env.PORT : process.env.DEFAULT_APP_PORT;
const parsedPort = Number(rawPort || 3000);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
const VALID_CLASS_FILTERS = new Set(CAR_CLASSES.map((c) => `class:${c.id}`));
const VALID_MODE_FILTERS = new Set(['all', 'classic', 'blitz', 'endless', 'hardcore', 'multiplayer']);
const DEFAULT_ALLOWED_ORIGIN = 'https://usaydzwebgame.netlify.app';
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function buildAllowedOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  const list = raw ? raw.split(',') : [DEFAULT_ALLOWED_ORIGIN];
  const origins = new Set<string>();
  for (const item of list) {
    const cleaned = item.trim().replace(/\/$/, '');
    if (cleaned) origins.add(cleaned);
  }
  const appUrl = process.env.APP_URL?.trim().replace(/\/$/, '');
  if (process.env.NODE_ENV !== 'production' && appUrl) {
    origins.add(appUrl);
  }
  return origins;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = buildAllowedOrigins();
  const isDev = process.env.NODE_ENV !== 'production';

  app.use((req, res, next) => {
    const originHeader = req.headers.origin;
    const isSameHost = (() => {
      if (typeof originHeader !== 'string' || !originHeader) return false;
      const forwardedHost = req.headers['x-forwarded-host'];
      const rawHost =
        typeof forwardedHost === 'string' && forwardedHost.trim().length > 0
          ? forwardedHost.split(',')[0].trim()
          : req.headers.host || '';
      if (!rawHost) return false;
      try {
        return new URL(originHeader).host.toLowerCase() === rawHost.toLowerCase();
      } catch {
        return false;
      }
    })();

    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = origin.replace(/\/$/, '');
        if (
          isSameHost ||
          allowedOrigins.has(normalized) ||
          (isDev && LOCALHOST_ORIGIN_RE.test(normalized))
        ) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    })(req, res, next);
  });

  // Start DB initialization immediately without blocking port binding / health checks
  let dbReady = false;
  let dbError: string | null = null;
  const dbReadyPromise = initDb()
    .then(() => {
      dbReady = true;
    })
    .catch((err) => {
      dbError = err instanceof Error ? err.message : String(err);
      console.error('Database initialization failed:', err);
    });

  // === Health (responds immediately for platform liveness probes) ===
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, dbReady, ...(dbError ? { dbError } : {}) });
  });

  // Ensure DB initialization has settled before handling stateful API routes
  app.use('/api', async (_req, res, next) => {
    if (!dbReady && !dbError) {
      await dbReadyPromise;
    }
    if (dbError && !dbReady) {
      res.status(503).json({ error: 'Database unavailable. Please try again shortly.' });
      return;
    }
    next();
  });

  // CSRF check for cookie-authenticated state-changing API requests
  app.use('/api', (req, res, next) => {
    const isMutation =
      req.method === 'POST' ||
      req.method === 'PUT' ||
      req.method === 'PATCH' ||
      req.method === 'DELETE';
    if (isMutation && extractSessionCookie(req) && !verifyCookieCsrf(req, allowedOrigins)) {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }
    next();
  });

  app.use(express.json({ limit: '256kb' }));

  // === Authentication Routes ===
  app.post('/api/auth/register', async (req, res) => {
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: uCheck.error });
        return;
      }
      const pCheck = validatePassword(req.body?.password);
      if (!pCheck.ok) {
        res.status(400).json({ error: pCheck.error });
        return;
      }

      const rawAvatar = req.body?.avatar;
      if (!isValidAvatarValue(rawAvatar)) {
        res.status(400).json({ error: 'Invalid profile picture format or size.' });
        return;
      }
      const avatar = typeof rawAvatar === 'string' && rawAvatar.length > 0 ? rawAvatar : null;

      const usernameLower = uCheck.username.toLowerCase();
      const existing = await findUserByUsernameLower(usernameLower);
      if (existing) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }

      const initialGarage = req.body?.garage ? sanitizeGarageState(req.body.garage) : undefined;
      const passwordHash = hashPassword(pCheck.password);
      const created = await createUser(
        uCheck.username,
        usernameLower,
        passwordHash,
        avatar,
        initialGarage
      );
      const sessionId = await createPersistentSession(created.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({ id: created.id, username: created.username });
      const userPayload = await getFullUserPayload(created);

      res.status(201).json({
        token,
        user: userPayload,
      });
    } catch (err) {
      console.error('Register error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: 'Enter a valid username and password.' });
        return;
      }
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!password) {
        res.status(400).json({ error: 'Password is required.' });
        return;
      }

      const user = await findUserByUsernameLower(uCheck.username.toLowerCase());
      if (!user || !verifyPassword(password, user.password_hash)) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const sessionId = await createPersistentSession(user.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({ id: user.id, username: user.username });
      const userPayload = await getFullUserPayload(user);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/logout', optionalAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const cookieSession = extractSessionCookie(req);
      if (cookieSession) {
        await revokeSessionId(cookieSession);
      } else if (req.sessionIdHash) {
        await deleteSessionByHash(req.sessionIdHash);
      }
    } catch (err) {
      console.error('Logout session cleanup error:', err);
    } finally {
      clearSessionCookie(req, res);
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        clearSessionCookie(req, res);
        res.status(401).json({ error: 'Account not found.' });
        return;
      }
      const token = signAuthToken({ id: dbUser.id, username: dbUser.username });
      const userPayload = await getFullUserPayload(dbUser);
      res.json({ token, user: userPayload });
    } catch (err) {
      console.error('Auth/me error:', err);
      res.status(500).json({ error: 'Unable to verify session right now.' });
    }
  });

  app.post('/api/auth/profile', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: uCheck.error });
        return;
      }

      const rawAvatar = req.body?.avatar;
      if (!isValidAvatarValue(rawAvatar)) {
        res.status(400).json({ error: 'Invalid profile picture format or size.' });
        return;
      }
      const avatar = typeof rawAvatar === 'string' && rawAvatar.length > 0 ? rawAvatar : null;

      const usernameLower = uCheck.username.toLowerCase();
      if (usernameLower !== dbUser.username_lower) {
        const existing = await findUserByUsernameLower(usernameLower);
        if (existing && existing.id !== dbUser.id) {
          res.status(409).json({ error: 'That username is already taken.' });
          return;
        }
      }

      let nextPasswordHash: string | undefined;
      const newPasswordRaw = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (newPasswordRaw.length > 0) {
        const currentPassword =
          typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
        if (!currentPassword || !verifyPassword(currentPassword, dbUser.password_hash)) {
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
        const pCheck = validatePassword(newPasswordRaw);
        if (!pCheck.ok) {
          res.status(400).json({ error: pCheck.error });
          return;
        }
        nextPasswordHash = hashPassword(pCheck.password);
      }

      const updated = await updateUserProfile({
        userId: dbUser.id,
        username: uCheck.username,
        usernameLower,
        avatar,
        passwordHash: nextPasswordHash,
      });

      if (!updated) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      if (nextPasswordHash) {
        await deleteUserSessions(updated.id);
        const freshSessionId = await createPersistentSession(updated.id);
        setSessionCookie(req, res, freshSessionId);
      }

      const token = signAuthToken({ id: updated.id, username: updated.username });
      const userPayload = await getFullUserPayload(updated);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      console.error('Profile update error:', err);
      res.status(500).json({ error: 'Unable to update profile right now.' });
    }
  });

  // === Cloud Garage, Upgrades, Career & Missions ===
  app.get('/api/career', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        credits: userPayload.credits,
        careerXp: userPayload.careerXp,
        stats: userPayload.stats,
        garage: userPayload.garage,
        missions: userPayload.missions,
        modeBestScores: userPayload.modeBestScores,
        isGrandmaster: userPayload.isGrandmaster,
      });
    } catch (err) {
      console.error('Career fetch error:', err);
      res.status(500).json({ error: 'Unable to load driver career right now.' });
    }
  });

  app.post('/api/garage', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const selectedCar =
        typeof req.body?.selectedCar === 'string' && VALID_CAR_IDS.has(req.body.selectedCar)
          ? req.body.selectedCar
          : 'apex';
      const customizations =
        req.body?.customizations && typeof req.body.customizations === 'object'
          ? (req.body.customizations as Record<string, CarCustomization>)
          : {};

      const updatedGarage = await saveUserGarageCosmetics(
        req.user.id,
        selectedCar,
        customizations
      );
      if (!updatedGarage) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      res.json({ garage: updatedGarage });
    } catch (err) {
      console.error('Garage sync error:', err);
      res.status(500).json({ error: 'Unable to sync garage right now.' });
    }
  });

  app.post('/api/garage/upgrade', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const upgradeKey = typeof req.body?.upgradeKey === 'string' ? (req.body.upgradeKey as UpgradeKey) : ('' as UpgradeKey);
      const outcome = await purchaseUserUpgrade(req.user.id, carSpec, upgradeKey);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({ credits: outcome.credits, garage: outcome.garage });
    } catch (err) {
      console.error('Upgrade purchase error:', err);
      res.status(500).json({ error: 'Unable to purchase upgrade right now.' });
    }
  });

  app.post('/api/garage/unlock', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const outcome = await unlockUserCar(req.user.id, carSpec);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({
        credits: outcome.credits,
        garage: outcome.garage,
        modeBestScores: outcome.modeBestScores,
        isGrandmaster: outcome.isGrandmaster,
      });
    } catch (err) {
      console.error('Vehicle unlock error:', err);
      res.status(500).json({ error: 'Unable to unlock vehicle right now.' });
    }
  });

  app.post('/api/runs/settle', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const runKey = typeof req.body?.runKey === 'string' ? req.body.runKey : '';
      const score = Number(req.body?.score);
      const distanceKm = Number(req.body?.distanceKm);
      const nearMisses = Number(req.body?.nearMisses);
      const takedowns = Number(req.body?.takedowns);
      const bossesDefeated = Number(req.body?.bossesDefeated ?? 0);
      const isMultiplayer = Boolean(req.body?.isMultiplayer);

      if (
        !Number.isFinite(score) ||
        score < 0 ||
        score > 50_000_000 ||
        !Number.isFinite(distanceKm) ||
        distanceKm < 0 ||
        distanceKm > 5000 ||
        !Number.isFinite(nearMisses) ||
        nearMisses < 0 ||
        nearMisses > 100_000 ||
        !Number.isFinite(takedowns) ||
        takedowns < 0 ||
        takedowns > 100_000 ||
        !Number.isFinite(bossesDefeated) ||
        bossesDefeated < 0 ||
        bossesDefeated > 2000
      ) {
        res.status(400).json({ error: 'Invalid run telemetry.' });
        return;
      }

      const settled = await settleUserRun({
        userId: req.user.id,
        runKey: runKey || `run_${req.user.id}_${Date.now()}`,
        score: Math.floor(score),
        distanceKm: Number(distanceKm.toFixed(2)),
        nearMisses: Math.floor(nearMisses),
        takedowns: Math.floor(takedowns),
        bossesDefeated: Math.floor(bossesDefeated),
        isMultiplayer,
      });

      if (!settled) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      res.json(settled);
    } catch (err) {
      console.error('Run settlement error:', err);
      res.status(500).json({ error: 'Unable to settle run rewards right now.' });
    }
  });

  // === Leaderboard & Ghost Routes ===
  app.get('/api/leaderboard', optionalAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const rawCar = typeof req.query.car === 'string' ? req.query.car : 'all';
      const carFilter =
        rawCar === 'all' || VALID_CAR_IDS.has(rawCar) || VALID_CLASS_FILTERS.has(rawCar)
          ? rawCar
          : 'all';
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'all';
      const modeFilter = VALID_MODE_FILTERS.has(rawMode) ? rawMode : 'all';

      const data = await getLeaderboardData(carFilter, modeFilter, req.user?.id ?? null, 25);
      res.json(data);
    } catch (err) {
      console.error('Leaderboard fetch error:', err);
      res.status(500).json({ error: 'Unable to load leaderboard right now.' });
    }
  });

  app.get('/api/ghost', async (req, res) => {
    try {
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawMode as SoloGameMode)
        ? (rawMode as SoloGameMode)
        : 'classic';
      const rawCar = typeof req.query.car === 'string' ? req.query.car : undefined;
      const ghost = await getTopGhostReplay(gameMode, rawCar);
      res.json({ ghost });
    } catch (err) {
      console.error('Ghost fetch error:', err);
      res.status(500).json({ error: 'Unable to load ghost replay.' });
    }
  });

  app.post('/api/leaderboard', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(carSpec)) {
        res.status(400).json({ error: 'Invalid car specification.' });
        return;
      }

      const score = Number(req.body?.score);
      const distanceKm = Number(req.body?.distanceKm);
      const sector = Number(req.body?.sector);
      const peakSpeedKmh = Number(req.body?.peakSpeedKmh);
      const nearMisses = Number(req.body?.nearMisses);
      const takedowns = Number(req.body?.takedowns);
      const mode = req.body?.mode === 'multiplayer' ? 'multiplayer' : 'solo';
      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';

      let invalidField: string | null = null;
      if (!Number.isFinite(score) || score < 0 || score > 50_000_000) invalidField = 'score';
      else if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 5000) invalidField = 'distance';
      else if (!Number.isFinite(sector) || sector < 1 || sector > 1000) invalidField = 'sector';
      else if (!Number.isFinite(peakSpeedKmh) || peakSpeedKmh < 0 || peakSpeedKmh > 2000) invalidField = 'peak speed';
      else if (!Number.isFinite(nearMisses) || nearMisses < 0 || nearMisses > 100_000) invalidField = 'near misses';
      else if (!Number.isFinite(takedowns) || takedowns < 0 || takedowns > 100_000) invalidField = 'takedowns';

      if (invalidField) {
        res.status(400).json({ error: `Invalid score submission payload (${invalidField}).` });
        return;
      }

      let ghostSamples: GhostSample[] | undefined;
      if (Array.isArray(req.body?.ghostSamples)) {
        ghostSamples = sanitizeGhostSamples(req.body.ghostSamples);
      }

      const { id, updated } = await insertScore({
        userId: dbUser.id,
        username: dbUser.username,
        carSpec,
        score: Math.floor(score),
        distanceKm: Number(distanceKm.toFixed(2)),
        sector: Math.floor(sector),
        peakSpeedKmh: Math.floor(peakSpeedKmh),
        nearMisses: Math.floor(nearMisses),
        takedowns: Math.floor(takedowns),
        mode,
        gameMode,
        ghostCustomization: req.body?.ghostCustomization as CarCustomization | undefined,
        ghostSamples,
      });

      if (!updated) {
        res.status(201).json({
          id,
          updated: false,
          myRank: null,
        });
        return;
      }

      const rankMode = mode === 'multiplayer' ? 'multiplayer' : gameMode;
      const [board, updatedPayload] = await Promise.all([
        getLeaderboardData('all', rankMode, dbUser.id, 25),
        getFullUserPayload(dbUser),
      ]);
      res.status(201).json({
        id,
        updated,
        myRank: board.myEntry?.rank ?? null,
        modeBestScores: updatedPayload.modeBestScores,
        isGrandmaster: updatedPayload.isGrandmaster,
        garage: updatedPayload.garage,
      });
    } catch (err) {
      console.error('Leaderboard submit error:', err);
      res.status(500).json({ error: 'Unable to save score right now.' });
    }
  });

  // === Room Check ===
  app.get('/api/rooms/:code', (req, res) => {
    const code = String(req.params.code || '');
    res.json(roomExists(code));
  });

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
    app.use(express.static(distDir));
    app.get('/{*path}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Redline Runner server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
