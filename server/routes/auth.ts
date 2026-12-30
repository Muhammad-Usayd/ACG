import { Router } from 'express';
import {
  AuthenticatedRequest,
  clearSessionCookie,
  createPersistentSession,
  extractBearerToken,
  extractSessionCookie,
  hashPassword,
  hashSessionId,
  invalidateTokenVersionCache,
  optionalAuth,
  requireAuth,
  revokeSessionId,
  setSessionCookie,
  signAuthToken,
  validatePassword,
  validateUsername,
  verifyDummyPassword,
  verifyPassword,
} from '../auth.ts';
import {
  clearActiveSoloRun,
  createUser,
  deleteSessionByHash,
  findUserById,
  findUserByUsernameLower,
  formatPublicAvatar,
  getFullUserPayload,
  getUserAvatarRecord,
  incrementTokenVersion,
  updateUserProfile,
} from '../db.ts';
import { disconnectSessionSockets, disconnectUserSockets, updateConnectedUserProfile } from '../rooms.ts';
import { sanitizeGarageState } from '../../src/game/progression.ts';
import {
  authLimiter,
  avatarLimiter,
  clearAccountFailures,
  clearCachedActiveSoloRun,
  decodeAvatarToBytes,
  getAccountLockRemainingMs,
  handleScryptBusy,
  isValidAvatarWithStructure,
  profileLimiter,
  recordAccountFailure,
} from '../middleware.ts';

export function createAuthRouter(): Router {
  const router = Router();

  router.get('/avatars/:userId', avatarLimiter, async (req, res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    try {
      const userId = Number(req.params.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).end();
        return;
      }
      const record = await getUserAvatarRecord(userId);
      if (!record.avatar) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).end();
        return;
      }

      res.setHeader('ETag', record.etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      if (req.headers['if-none-match'] === record.etag) {
        res.status(304).end();
        return;
      }

      const decoded = decodeAvatarToBytes(record.avatar);
      if (!decoded) {
        res.removeHeader('ETag');
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', decoded.contentType);
      res.setHeader('Content-Length', String(decoded.body.length));
      res.end(decoded.body);
    } catch (err) {
      console.error('Avatar fetch error:', err);
      res.setHeader('Cache-Control', 'no-store');
      res.status(500).end();
    }
  });

  router.post('/auth/register', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: uCheck.error });
        return;
      }
      const pCheck = validatePassword(req.body?.password, 'set');
      if (!pCheck.ok) {
        res.status(400).json({ error: pCheck.error });
        return;
      }

      const rawAvatar = req.body?.avatar;
      if (!isValidAvatarWithStructure(rawAvatar)) {
        res.status(400).json({ error: 'Invalid profile picture format or dimensions.' });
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
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Register error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  router.post('/auth/login', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: 'Enter a valid username and password.' });
        return;
      }
      const pCheck = validatePassword(req.body?.password, 'login');
      if (!pCheck.ok) {
        res.status(400).json({ error: 'Enter a valid username and password.' });
        return;
      }

      const usernameLower = uCheck.username.toLowerCase();
      const lockoutKey = `login:${usernameLower}`;
      const waitMs = await getAccountLockRemainingMs(lockoutKey);
      if (waitMs > 0) {
        res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
        res.status(429).json({ error: 'Too many failed attempts for this account. Please wait.' });
        return;
      }

      const user = await findUserByUsernameLower(usernameLower);
      if (!user) {
        await verifyDummyPassword(pCheck.password);
        await recordAccountFailure(lockoutKey);
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const valid = await verifyPassword(pCheck.password, user.password_hash);
      if (!valid) {
        await recordAccountFailure(lockoutKey);
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      await clearAccountFailures(lockoutKey);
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
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  router.post('/auth/logout', optionalAuth, async (req: AuthenticatedRequest, res) => {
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

      if (cookieSession) {
        const cookieHash = hashSessionId(cookieSession);
        tasks.push(revokeSessionId(cookieSession));
        disconnectHashOnce(cookieHash);
      }

      if (req.sessionIdHash) {
        tasks.push(deleteSessionByHash(req.sessionIdHash));
        disconnectHashOnce(req.sessionIdHash);
      } else if (bearer) {
        tasks.push(revokeSessionId(bearer));
        disconnectHashOnce(hashSessionId(bearer));
      }

      const usedStatelessBearerOnly =
        Boolean(req.user?.id) && req.authSource === 'bearer' && !req.sessionIdHash && !cookieSession;
      if (usedStatelessBearerOnly && req.user?.id) {
        tasks.push(
          incrementTokenVersion(req.user.id).then(() => {
            invalidateTokenVersionCache(req.user!.id);
          })
        );
        clearCachedActiveSoloRun(req.user.id);
        tasks.push(clearActiveSoloRun(req.user.id));
        disconnectUserSockets(req.user.id);
      }

      await Promise.allSettled(tasks);
    } catch (err) {
      console.error('Logout session cleanup error:', err);
    } finally {
      clearSessionCookie(req, res);
    }
    res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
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
      const token = signAuthToken({
        id: dbUser.id,
        username: dbUser.username,
        tokenVersion: dbUser.token_version,
      });
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      console.error('Auth/me error:', err);
      res.status(500).json({ error: 'Unable to verify session right now.' });
    }
  });

  router.post('/auth/profile', profileLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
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

      const hasAvatarField = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'avatar');
      let avatar: string | null | undefined = undefined;
      if (hasAvatarField) {
        const rawAvatar = req.body?.avatar;
        if (!isValidAvatarWithStructure(rawAvatar)) {
          res.status(400).json({ error: 'Invalid profile picture format or dimensions.' });
          return;
        }
        avatar = typeof rawAvatar === 'string' && rawAvatar.length > 0 ? rawAvatar : null;
      }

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
        const pwCheckKey = `pwchange:${dbUser.id}`;
        const waitMs = await getAccountLockRemainingMs(pwCheckKey);
        if (waitMs > 0) {
          res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
          res.status(429).json({ error: 'Too many failed password checks. Please wait.' });
          return;
        }
        const currentPassword =
          typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
        if (!currentPassword || !(await verifyPassword(currentPassword, dbUser.password_hash))) {
          await recordAccountFailure(pwCheckKey);
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
        await clearAccountFailures(pwCheckKey);

        const pCheck = validatePassword(newPasswordRaw, 'set');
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

      if (nextPasswordHash) {
        invalidateTokenVersionCache(updated.id);
        clearCachedActiveSoloRun(updated.id);
        await clearActiveSoloRun(updated.id);
        disconnectUserSockets(updated.id);
        const nextSessionId = await createPersistentSession(updated.id);
        setSessionCookie(req, res, nextSessionId);
      } else {
        const avatarRecord = await getUserAvatarRecord(updated.id);
        updateConnectedUserProfile(updated.id, {
          username: updated.username,
          avatar: formatPublicAvatar(updated.id, avatarRecord.avatar, avatarRecord.etag),
          isFounder: Boolean(updated.is_founder),
        });
      }

      const token = signAuthToken({
        id: updated.id,
        username: updated.username,
        tokenVersion: updated.token_version,
      });
      const userPayload = await getFullUserPayload(updated);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Profile update error:', err);
      res.status(500).json({ error: 'Unable to update profile right now.' });
    }
  });

  return router;
}
