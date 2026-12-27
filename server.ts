import './server/env.ts';
import cors, { type CorsOptionsDelegate } from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import http from 'http';
import path from 'path';
import zlib from 'node:zlib';
import {
  AuthenticatedRequest,
  MAX_RUN_DURATION_MS,
  buildAllowedOrigins,
  clearSessionCookie,
  createPersistentSession,
  extractBearerToken,
  extractSessionCookie,
  hashPassword,
  hashRunMetrics,
  hashSessionId,
  invalidateTokenVersionCache,
  isOriginAllowed,
  optionalAuth,
  requireAuth,
  revokeSessionId,
  setSessionCookie,
  signAuthToken,
  signRunToken,
  validatePassword,
  validateRunMetrics,
  validateUsername,
  verifyCookieCsrf,
  verifyPassword,
  verifyRunToken,
} from './server/auth.ts';
import {
  consumeRunNonce,
  createUser,
  deleteSessionByHash,
  extractCloudGarage,
  findUserById,
  findUserByUsernameLower,
  getDbMode,
  getFullUserPayload,
  getLeaderboardData,
  getTopGhostReplay,
  getUserAvatarRecord,
  getUserGrandmasterSummary,
  initDb,
  insertScore,
  purchaseUserUpgrade,
  releaseRunNonce,
  saveUserGarageCosmetics,
  saveUserSettings,
  settleUserRun,
  unlockUserCar,
  updateUserProfile,
} from './server/db.ts';
import {
  attachMultiplayerWebSocket,
  closeMultiplayerWebSocket,
  disconnectSessionSockets,
  disconnectUserSockets,
  roomExists,
  verifyMultiplayerRun,
} from './server/rooms.ts';
import { AVATAR_PRESETS, isValidAvatarValue } from './src/game/avatars.ts';
import {
  DEFAULT_CAR_UPGRADES,
  GhostSample,
  SoloGameMode,
  UpgradeKey,
  VALID_GAME_MODES,
  sanitizeGarageState,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from './src/game/progression.ts';
import { CAR_CLASSES, CarCustomization, VALID_CAR_IDS } from './src/game/vehicles.ts';

const isProduction = process.env.NODE_ENV === 'production';
const rawPort = isProduction ? process.env.PORT : process.env.DEFAULT_APP_PORT;
const parsedPort = Number(rawPort || 3000);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
const VALID_CLASS_FILTERS = new Set(CAR_CLASSES.map((c) => `class:${c.id}`));
const VALID_MODE_FILTERS = new Set(['all', 'classic', 'blitz', 'endless', 'hardcore', 'multiplayer']);
const AVATAR_PRESET_MAP = new Map(AVATAR_PRESETS.map((p) => [p.id, p.dataUrl]));
const JSON_COMPRESS_MIN_BYTES = 1024;
const DB_RETRY_BASE_MS = 5_000;
const DB_RETRY_MAX_MS = 30_000;

function hasValidImageMagicBytes(mime: string, buf: Buffer): boolean {
  if (mime === 'png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function isValidAvatarWithMagicBytes(raw: unknown): boolean {
  if (!isValidAvatarValue(raw)) return false;
  if (raw === null || raw === undefined || raw === '') return true;
  if (typeof raw !== 'string') return false;
  if (AVATAR_PRESET_MAP.has(raw)) return true;

  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return false;
  try {
    const decoded = Buffer.from(match[2], 'base64');
    return decoded.length > 0 && hasValidImageMagicBytes(match[1], decoded);
  } catch {
    return false;
  }
}

function decodeAvatarToBytes(avatar: string): { contentType: string; body: Buffer } | null {
  const presetDataUrl = AVATAR_PRESET_MAP.get(avatar);
  if (presetDataUrl) {
    const svgPrefix = 'data:image/svg+xml;utf8,';
    if (presetDataUrl.startsWith(svgPrefix)) {
      return {
        contentType: 'image/svg+xml; charset=utf-8',
        body: Buffer.from(decodeURIComponent(presetDataUrl.slice(svgPrefix.length)), 'utf8'),
      };
    }
  }
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(avatar);
  if (!match) return null;
  try {
    const body = Buffer.from(match[2], 'base64');
    if (!hasValidImageMagicBytes(match[1], body)) return null;
    return {
      contentType: `image/${match[1]}`,
      body,
    };
  } catch {
    return null;
  }
}

function compressJsonMiddleware(req: Request, res: Response, next: NextFunction): void {
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.headersSent || req.method === 'HEAD') {
      return originalJson(body);
    }
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding) {
      return originalJson(body);
    }
    let payload: Buffer;
    try {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
    } catch {
      return originalJson(body);
    }
    if (payload.length < JSON_COMPRESS_MIN_BYTES) {
      return originalJson(body);
    }

    res.vary('Accept-Encoding');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (/\bbr\b/i.test(acceptEncoding)) {
      zlib.brotliCompress(
        payload,
        { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } },
        (err, compressed) => {
          if (err || res.headersSent) {
            if (!res.headersSent) {
              res.setHeader('Content-Length', String(payload.length));
              res.end(payload);
            }
            return;
          }
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Content-Length', String(compressed.length));
          res.end(compressed);
        }
      );
      return res;
    }

    if (/\bgzip\b/i.test(acceptEncoding)) {
      zlib.gzip(payload, { level: 6 }, (err, compressed) => {
        if (err || res.headersSent) {
          if (!res.headersSent) {
            res.setHeader('Content-Length', String(payload.length));
            res.end(payload);
          }
          return;
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(compressed.length));
        res.end(compressed);
      });
      return res;
    }

    res.setHeader('Content-Length', String(payload.length));
    res.end(payload);
    return res;
  }) as Response['json'];
  next();
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: false,
    })
  );

  const allowedOrigins = buildAllowedOrigins();
  const corsOptionsDelegate: CorsOptionsDelegate<Request> = (req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      callback(null, {
        origin: true,
        credentials: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      });
      return;
    }
    const allowed = isOriginAllowed(origin, req.headers.host, allowedOrigins);
    callback(null, {
      origin: allowed,
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    });
  };
  app.use(cors(corsOptionsDelegate));

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 180,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/health' || req.path.startsWith('/avatars/'),
    message: { error: 'Too many requests. Please slow down and try again shortly.' },
  });

  const avatarLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many avatar requests. Please slow down.' },
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Please wait a few minutes.' },
  });

  const profileLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many profile updates. Please wait a few minutes.' },
  });

  const runActionLimiter = rateLimit({
    windowMs: 5 * 60_000,
    limit: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many run submissions. Please wait a moment.' },
  });

  // DB init with retry backoff so transient Turso cold-start errors recover automatically
  let dbReady = false;
  let dbInitInFlight: Promise<void> | null = null;
  let dbRetryDelayMs = DB_RETRY_BASE_MS;
  let dbNextRetryAt = 0;

  const ensureDbInit = async (): Promise<boolean> => {
    if (dbReady) return true;
    const now = Date.now();
    if (!dbInitInFlight && now < dbNextRetryAt) {
      return false;
    }
    if (!dbInitInFlight) {
      dbInitInFlight = initDb()
        .then(() => {
          dbReady = true;
          dbRetryDelayMs = DB_RETRY_BASE_MS;
          dbNextRetryAt = 0;
        })
        .catch((err) => {
          console.error('Database initialization failed:', err);
          dbNextRetryAt = Date.now() + dbRetryDelayMs;
          dbRetryDelayMs = Math.min(DB_RETRY_MAX_MS, dbRetryDelayMs * 2);
        })
        .finally(() => {
          dbInitInFlight = null;
        });
    }
    await dbInitInFlight;
    return dbReady;
  };

  void ensureDbInit();

  // === Health (never leaks internal DB error messages) ===
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, dbReady, dbMode: getDbMode() });
  });

  app.use('/api', apiLimiter);
  app.use('/api', compressJsonMiddleware);

  // Ensure DB initialization has succeeded before handling stateful API routes
  app.use('/api', async (_req, res, next) => {
    const ready = await ensureDbInit();
    if (!ready) {
      res.status(503).json({ error: 'Database unavailable. Please try again shortly.' });
      return;
    }
    next();
  });

  // CSRF check for cookie-authenticated state-changing API requests (never trusts X-Forwarded-Host)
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

  // === Cacheable Avatar Asset Route ===
  app.get('/api/avatars/:userId', avatarLimiter, async (req, res) => {
    try {
      const userId = Number(req.params.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        res.status(400).end();
        return;
      }
      const record = await getUserAvatarRecord(userId);
      res.setHeader('ETag', record.etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', 'sandbox');

      if (req.headers['if-none-match'] === record.etag) {
        res.status(304).end();
        return;
      }
      if (!record.avatar) {
        res.status(404).end();
        return;
      }
      const decoded = decodeAvatarToBytes(record.avatar);
      if (!decoded) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', decoded.contentType);
      res.setHeader('Content-Length', String(decoded.body.length));
      res.end(decoded.body);
    } catch (err) {
      console.error('Avatar fetch error:', err);
      res.status(500).end();
    }
  });

  // === Authentication Routes ===
  app.post('/api/auth/register', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
      if (!isValidAvatarWithMagicBytes(rawAvatar)) {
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
      const passwordHash = await hashPassword(pCheck.password);
      const created = await createUser(
        uCheck.username,
        usernameLower,
        passwordHash,
        avatar,
        initialGarage
      );
      const sessionId = await createPersistentSession(created.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({
        id: created.id,
        username: created.username,
        tokenVersion: created.token_version,
      });
      const userPayload = await getFullUserPayload(created);

      res.status(201).json({
        token,
        sessionId,
        user: userPayload,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Register error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  app.post('/api/auth/login', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
      if (!user || !(await verifyPassword(password, user.password_hash))) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const sessionId = await createPersistentSession(user.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({
        id: user.id,
        username: user.username,
        tokenVersion: user.token_version,
      });
      const userPayload = await getFullUserPayload(user);
      res.json({
        token,
        sessionId,
        user: userPayload,
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/logout', optionalAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const cookieSession = extractSessionCookie(req);
      const bearer = extractBearerToken(req);
      const tasks: Promise<unknown>[] = [];
      const disconnectedHashes = new Set<string>();

      const disconnectHashOnce = (idHash: string) => {
        if (!idHash || disconnectedHashes.has(idHash)) return;
        disconnectedHashes.add(idHash);
        disconnectSessionSockets(idHash);
      };

      // Single-device logout: revoke only the current session without killing other devices.
      if (req.sessionIdHash) {
        tasks.push(deleteSessionByHash(req.sessionIdHash));
        disconnectHashOnce(req.sessionIdHash);
      } else if (bearer) {
        // Explicit Authorization header takes precedence; do not revoke an unrelated cookie session.
        tasks.push(revokeSessionId(bearer));
        disconnectHashOnce(hashSessionId(bearer));
      } else if (cookieSession) {
        tasks.push(revokeSessionId(cookieSession));
        disconnectHashOnce(hashSessionId(cookieSession));
      }

      if (cookieSession && (!bearer || bearer === cookieSession)) {
        const cookieHash = hashSessionId(cookieSession);
        if (!disconnectedHashes.has(cookieHash)) {
          tasks.push(revokeSessionId(cookieSession));
          disconnectHashOnce(cookieHash);
        }
      }

      await Promise.allSettled(tasks);
    } catch (err) {
      console.error('Logout session cleanup error:', err);
    } finally {
      clearSessionCookie(req, res);
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
      const bearer = extractBearerToken(req);
      const cookieSession = extractSessionCookie(req);
      if (!cookieSession && bearer && req.sessionIdHash) {
        setSessionCookie(req, res, bearer);
      }
      const token = signAuthToken({
        id: dbUser.id,
        username: dbUser.username,
        tokenVersion: dbUser.token_version,
      });
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        token,
        ...(cookieSession
          ? { sessionId: cookieSession }
          : bearer && req.sessionIdHash
            ? { sessionId: bearer }
            : {}),
        user: userPayload,
      });
    } catch (err) {
      console.error('Auth/me error:', err);
      res.status(500).json({ error: 'Unable to verify session right now.' });
    }
  });

  app.post('/api/auth/profile', profileLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
      if (!isValidAvatarWithMagicBytes(rawAvatar)) {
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
        if (!currentPassword || !(await verifyPassword(currentPassword, dbUser.password_hash))) {
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
        const pCheck = validatePassword(newPasswordRaw);
        if (!pCheck.ok) {
          res.status(400).json({ error: pCheck.error });
          return;
        }
        nextPasswordHash = await hashPassword(pCheck.password);
      }

      const updated = await updateUserProfile({
        userId: dbUser.id,
        username: uCheck.username,
        usernameLower,
        previousUsername: dbUser.username,
        avatar,
        passwordHash: nextPasswordHash,
      });

      if (!updated) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      let nextSessionId: string | undefined;
      if (nextPasswordHash) {
        // updateUserProfile already atomically bumped token_version and deleted old sessions.
        invalidateTokenVersionCache(updated.id);
        disconnectUserSockets(updated.id);
        nextSessionId = await createPersistentSession(updated.id);
        setSessionCookie(req, res, nextSessionId);
      }

      const token = signAuthToken({
        id: updated.id,
        username: updated.username,
        tokenVersion: updated.token_version,
      });
      const userPayload = await getFullUserPayload(updated);
      res.json({
        token,
        ...(nextSessionId ? { sessionId: nextSessionId } : {}),
        user: userPayload,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Profile update error:', err);
      res.status(500).json({ error: 'Unable to update profile right now.' });
    }
  });

  // === Cloud Garage, Upgrades, Career & Missions ===
  app.get('/api/career', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
        isFounder: userPayload.isFounder,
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
        req.body?.customizations &&
        typeof req.body.customizations === 'object' &&
        !Array.isArray(req.body.customizations)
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
      const upgradeKey =
        typeof req.body?.upgradeKey === 'string'
          ? (req.body.upgradeKey as UpgradeKey)
          : ('' as UpgradeKey);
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

  app.post('/api/settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const settings = await saveUserSettings(req.user.id, {
        soloMode:
          typeof req.body?.soloMode === 'string' ? (req.body.soloMode as SoloGameMode) : undefined,
        isMuted: req.body?.isMuted,
        autoAccelerate: req.body?.autoAccelerate,
        tiltEnabled: req.body?.tiltEnabled,
        hapticsEnabled: req.body?.hapticsEnabled,
        ghostEnabled: req.body?.ghostEnabled,
      });
      res.json({ settings });
    } catch (err) {
      console.error('Settings sync error:', err);
      res.status(500).json({ error: 'Unable to save settings right now.' });
    }
  });

  // === Signed Run Session Issuance (Solo only; MP tokens are minted in server/rooms.ts) ===
  app.post('/api/runs/start', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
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

      const rawCarSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(rawCarSpec)) {
        res.status(400).json({ error: 'Invalid vehicle specification.' });
        return;
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(rawCarSpec)) {
        res.status(403).json({ error: 'Unlock this vehicle before starting a ranked run.' });
        return;
      }

      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';

      const issued = signRunToken({
        userId: dbUser.id,
        carSpec: rawCarSpec,
        gameMode,
        isMultiplayer: false,
      });

      res.status(201).json({
        runToken: issued.runToken,
        startedAt: issued.startedAt,
        expiresAt: issued.expiresAt,
      });
    } catch (err) {
      console.error('Run start error:', err);
      res.status(500).json({ error: 'Unable to start run session right now.' });
    }
  });

  app.post('/api/runs/settle', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let consumedNonce: string | null = null;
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

      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(carSpec)) {
        res.status(400).json({ error: 'Invalid vehicle specification.' });
        return;
      }
      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';
      const rawSector = Number(req.body?.sector ?? 1);
      const rawPeakSpeed = Number(req.body?.peakSpeedKmh ?? 0);
      const cleanScore = Math.floor(score);
      const cleanDistanceKm = Number(distanceKm.toFixed(2));
      const cleanSector = Number.isFinite(rawSector)
        ? Math.max(1, Math.min(1000, Math.floor(rawSector)))
        : 1;
      const cleanPeakSpeedKmh = Number.isFinite(rawPeakSpeed)
        ? Math.max(0, Math.min(2000, Math.floor(rawPeakSpeed)))
        : 0;
      const cleanNearMisses = Math.floor(nearMisses);
      const cleanTakedowns = Math.floor(takedowns);
      const cleanBossesDefeated = Math.floor(bossesDefeated);

      const tokenCheck = verifyRunToken(req.body?.runToken, dbUser.id);
      if (tokenCheck.ok === false) {
        res.status(403).json({ error: tokenCheck.error });
        return;
      }
      if (
        tokenCheck.payload.car !== carSpec ||
        tokenCheck.payload.mode !== gameMode ||
        tokenCheck.payload.mp !== isMultiplayer
      ) {
        res.status(403).json({ error: 'Run telemetry does not match the started run.' });
        return;
      }

      if (tokenCheck.payload.mp) {
        const mpCheck = verifyMultiplayerRun({
          userId: dbUser.id,
          roomCode: tokenCheck.payload.room,
          carSpec,
          gameMode,
          startedAt: tokenCheck.payload.iat,
          score: cleanScore,
          distanceKm: cleanDistanceKm,
          sector: cleanSector,
          peakSpeedKmh: cleanPeakSpeedKmh,
          nearMisses: cleanNearMisses,
          takedowns: cleanTakedowns,
        });
        if (mpCheck.ok === false) {
          res.status(403).json({ error: mpCheck.error });
          return;
        }
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(carSpec)) {
        res.status(403).json({ error: 'Vehicle is not unlocked on this account.' });
        return;
      }
      const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

      const metricsCheck = validateRunMetrics({
        carSpec,
        upgrades: authoritativeUpgrades,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        elapsedMs: tokenCheck.elapsedMs,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });
      if (metricsCheck.ok === false) {
        res.status(400).json({ error: metricsCheck.error });
        return;
      }

      const payloadHash = hashRunMetrics({
        carSpec,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });

      const nonceCheck = await consumeRunNonce(
        tokenCheck.payload.nonce,
        'settle',
        dbUser.id,
        tokenCheck.payload.iat + MAX_RUN_DURATION_MS,
        payloadHash
      );
      if (nonceCheck.ok === false) {
        res.status(409).json({
          error:
            nonceCheck.reason === 'payload_mismatch'
              ? 'Run telemetry does not match the score submitted for this run.'
              : 'This run has already been settled.',
        });
        return;
      }
      consumedNonce = tokenCheck.payload.nonce;

      // Always derive run_key server-side from the verified nonce; ignore any client runKey.
      const serverRunKey = `run_${dbUser.id}_${tokenCheck.payload.nonce}`;
      const settled = await settleUserRun({
        userId: dbUser.id,
        runKey: serverRunKey,
        carSpec,
        gameMode,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
        isMultiplayer: tokenCheck.payload.mp,
      });

      if (!settled) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      consumedNonce = null;
      res.json(settled);
    } catch (err) {
      if (consumedNonce) {
        void releaseRunNonce(consumedNonce, 'settle').catch(() => {});
      }
      const status = (err as { status?: number })?.status;
      if (status === 409) {
        res.status(409).json({ error: 'Run settlement conflicted with another update. Please retry.' });
        return;
      }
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

  app.post('/api/leaderboard', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    let consumedNonce: string | null = null;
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
      const bossesDefeated = Number(req.body?.bossesDefeated ?? 0);
      const mode = req.body?.mode === 'multiplayer' ? 'multiplayer' : 'solo';
      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';

      let invalidField: string | null = null;
      if (!Number.isFinite(score) || score < 0 || score > 50_000_000) invalidField = 'score';
      else if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 5000)
        invalidField = 'distance';
      else if (!Number.isFinite(sector) || sector < 1 || sector > 1000) invalidField = 'sector';
      else if (!Number.isFinite(peakSpeedKmh) || peakSpeedKmh < 0 || peakSpeedKmh > 2000)
        invalidField = 'peak speed';
      else if (!Number.isFinite(nearMisses) || nearMisses < 0 || nearMisses > 100_000)
        invalidField = 'near misses';
      else if (!Number.isFinite(takedowns) || takedowns < 0 || takedowns > 100_000)
        invalidField = 'takedowns';
      else if (!Number.isFinite(bossesDefeated) || bossesDefeated < 0 || bossesDefeated > 2000)
        invalidField = 'bosses';

      if (invalidField) {
        res.status(400).json({ error: `Invalid score submission payload (${invalidField}).` });
        return;
      }

      const cleanScore = Math.floor(score);
      const cleanDistanceKm = Number(distanceKm.toFixed(2));
      const cleanSector = Math.floor(sector);
      const cleanPeakSpeedKmh = Math.floor(peakSpeedKmh);
      const cleanNearMisses = Math.floor(nearMisses);
      const cleanTakedowns = Math.floor(takedowns);
      const cleanBossesDefeated = Math.floor(bossesDefeated);

      const tokenCheck = verifyRunToken(req.body?.runToken, dbUser.id);
      if (tokenCheck.ok === false) {
        res.status(403).json({ error: tokenCheck.error });
        return;
      }
      const expectedMode = tokenCheck.payload.mp ? 'multiplayer' : 'solo';
      if (
        tokenCheck.payload.car !== carSpec ||
        tokenCheck.payload.mode !== gameMode ||
        mode !== expectedMode
      ) {
        res.status(403).json({ error: 'Score submission does not match the started run.' });
        return;
      }

      if (tokenCheck.payload.mp) {
        const mpCheck = verifyMultiplayerRun({
          userId: dbUser.id,
          roomCode: tokenCheck.payload.room,
          carSpec,
          gameMode,
          startedAt: tokenCheck.payload.iat,
          score: cleanScore,
          distanceKm: cleanDistanceKm,
          sector: cleanSector,
          peakSpeedKmh: cleanPeakSpeedKmh,
          nearMisses: cleanNearMisses,
          takedowns: cleanTakedowns,
        });
        if (mpCheck.ok === false) {
          res.status(403).json({ error: mpCheck.error });
          return;
        }
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(carSpec)) {
        res.status(403).json({ error: 'Vehicle is not unlocked on this account.' });
        return;
      }
      const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

      const metricsCheck = validateRunMetrics({
        carSpec,
        upgrades: authoritativeUpgrades,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        elapsedMs: tokenCheck.elapsedMs,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });
      if (metricsCheck.ok === false) {
        res.status(400).json({ error: metricsCheck.error });
        return;
      }

      const payloadHash = hashRunMetrics({
        carSpec,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });

      const nonceCheck = await consumeRunNonce(
        tokenCheck.payload.nonce,
        'leaderboard',
        dbUser.id,
        tokenCheck.payload.iat + MAX_RUN_DURATION_MS,
        payloadHash
      );
      if (nonceCheck.ok === false) {
        res.status(409).json({
          error:
            nonceCheck.reason === 'payload_mismatch'
              ? 'Score submission does not match settled telemetry for this run.'
              : 'This run has already been submitted.',
        });
        return;
      }
      consumedNonce = tokenCheck.payload.nonce;

      let ghostSamples: GhostSample[] | undefined;
      if (Array.isArray(req.body?.ghostSamples)) {
        ghostSamples = sanitizeGhostSamples(req.body.ghostSamples);
      }

      const { id, updated } = await insertScore({
        userId: dbUser.id,
        username: dbUser.username,
        carSpec,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        mode,
        gameMode,
        ghostCustomization: req.body?.ghostCustomization as CarCustomization | undefined,
        ghostSamples,
      });

      consumedNonce = null;

      if (!updated) {
        res.status(201).json({
          id,
          updated: false,
          myRank: null,
        });
        return;
      }

      const includeRank = req.query.includeRank === '1';
      if (includeRank) {
        const rankMode = mode === 'multiplayer' ? 'multiplayer' : gameMode;
        const [board, summary] = await Promise.all([
          getLeaderboardData('all', rankMode, dbUser.id, 25),
          getUserGrandmasterSummary(dbUser),
        ]);
        res.status(201).json({
          id,
          updated,
          myRank: board.myEntry?.rank ?? null,
          modeBestScores: summary.modeBestScores,
          isGrandmaster: summary.isGrandmaster,
          garage: summary.garage,
        });
        return;
      }

      const summary = await getUserGrandmasterSummary(dbUser);
      res.status(201).json({
        id,
        updated,
        myRank: null,
        modeBestScores: summary.modeBestScores,
        isGrandmaster: summary.isGrandmaster,
        garage: summary.garage,
      });
    } catch (err) {
      if (consumedNonce) {
        void releaseRunNonce(consumedNonce, 'leaderboard').catch(() => {});
      }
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
    closeMultiplayerWebSocket();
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