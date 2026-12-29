import { Router } from 'express';
import {
  AuthenticatedRequest,
  getMaxRunDurationMs,
  hashRunMetrics,
  optionalAuth,
  requireAuth,
  signRunToken,
  upgradesMatchTuple,
  validateGhostReplayConsistency,
  validateRunMetrics,
  verifyRunToken,
} from '../auth.ts';
import {
  consumeRunNonce,
  extractCloudGarage,
  findUserById,
  getLeaderboardData,
  getTopGhostReplay,
  getUserGrandmasterSummary,
  insertScore,
  settleUserRun,
} from '../db.ts';
import { roomExistsShared, verifyMultiplayerRun } from '../rooms.ts';
import {
  DEFAULT_CAR_UPGRADES,
  GhostSample,
  SoloGameMode,
  VALID_GAME_MODES,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from '../../src/game/progression.ts';
import type { ApiErrorCode } from '../../src/game/errorCodes.ts';
import { CAR_CLASSES, CarCustomization, VALID_CAR_IDS } from '../../src/game/vehicles.ts';
import {
  isActiveSoloRunNonce,
  leaderboardLimiter,
  roomLookupLimiter,
  runActionLimiter,
  suspiciousRunLimiter,
  trackActiveSoloRun,
} from '../middleware.ts';
import { logError, logWarn } from '../logger.ts';
import {
  recordRaceDuration,
  recordSettlementOutcome,
  recordTokenRejection,
} from '../metrics.ts';

const VALID_CLASS_FILTERS = new Set(CAR_CLASSES.map((c) => `class:${c.id}`));
const VALID_MODE_FILTERS = new Set(['all', 'classic', 'blitz', 'endless', 'hardcore', 'multiplayer']);

export function createRunsRouter(): Router {
  const router = Router();

  router.post('/runs/start', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.', code: 'AUTH_REQUIRED' });
        return;
      }

      const rawCarSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(rawCarSpec)) {
        res.status(400).json({ error: 'Invalid vehicle specification.', code: 'CAR_MISMATCH' });
        return;
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(rawCarSpec)) {
        res.status(403).json({
          error: 'Unlock this vehicle before starting a ranked run.',
          code: 'CAR_LOCKED',
        });
        return;
      }

      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';
      const upgrades = sanitizeUpgrades(garage.upgrades[rawCarSpec] ?? DEFAULT_CAR_UPGRADES);

      const issued = signRunToken({
        userId: dbUser.id,
        carSpec: rawCarSpec,
        gameMode,
        upgrades,
        isMultiplayer: false,
      });
      await trackActiveSoloRun(dbUser.id, issued.nonce, issued.startedAt, issued.expiresAt);

      res.status(201).json({
        runToken: issued.runToken,
        startedAt: issued.startedAt,
        expiresAt: issued.expiresAt,
      });
    } catch (err) {
      logError('run_start_error', { err }, req);
      res.status(500).json({ error: 'Unable to start run session right now.', code: 'SERVER_ERROR' });
    }
  });

  router.post(
    '/runs/settle',
    runActionLimiter,
    requireAuth,
    suspiciousRunLimiter,
    async (req: AuthenticatedRequest, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const reject = (status: number, code: ApiErrorCode, error: string, extra?: Record<string, unknown>) => {
        recordSettlementOutcome(false, code);
        logWarn('settlement_rejected', { userId: req.user?.id, code, error, ...extra }, req);
        res.status(status).json({ error, code });
      };

      try {
        if (!req.user) {
          reject(401, 'AUTH_REQUIRED', 'Authentication required.');
          return;
        }
        const dbUser = req.dbUser ?? (await findUserById(req.user.id));
        if (!dbUser) {
          reject(401, 'USER_NOT_FOUND', 'Account not found.');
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
          reject(400, 'TELEMETRY_BOUNDS', 'Invalid run telemetry.');
          return;
        }

        const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
        if (!VALID_CAR_IDS.has(carSpec)) {
          reject(400, 'CAR_MISMATCH', 'Invalid vehicle specification.');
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
          reject(403, tokenCheck.code, tokenCheck.error);
          return;
        }
        if (tokenCheck.payload.car !== carSpec || tokenCheck.payload.mp !== isMultiplayer) {
          reject(403, 'CAR_MISMATCH', 'Run telemetry does not match the started run.');
          return;
        }
        if (tokenCheck.payload.mode !== gameMode) {
          reject(403, 'MODE_MISMATCH', 'Run game mode does not match the started run.');
          return;
        }

        if (!tokenCheck.payload.mp && !(await isActiveSoloRunNonce(dbUser.id, tokenCheck.payload.nonce))) {
          reject(409, 'RUN_TOKEN_REPLACED', 'Run token has been replaced by a newer run or expired.');
          return;
        }

        const garage = extractCloudGarage(dbUser);
        if (!garage.unlockedCars.includes(carSpec)) {
          reject(403, 'CAR_LOCKED', 'Vehicle is not unlocked on this account.');
          return;
        }
        const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

        if (!upgradesMatchTuple(authoritativeUpgrades, tokenCheck.payload.up)) {
          reject(
            409,
            'UPGRADES_MISMATCH',
            'Vehicle upgrades changed after race start, so this run cannot be settled.',
            { carSpec, tokenUpgrades: tokenCheck.payload.up, currentUpgrades: authoritativeUpgrades }
          );
          return;
        }

        if (tokenCheck.payload.mp) {
          const mpCheck = await verifyMultiplayerRun({
            userId: dbUser.id,
            roomCode: tokenCheck.payload.room,
            matchId: tokenCheck.payload.matchId,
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
            reject(403, 'MULTIPLAYER_UNVERIFIED', mpCheck.error);
            return;
          }
        }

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
          reject(400, metricsCheck.code, metricsCheck.error, {
            score: cleanScore,
            distanceKm: cleanDistanceKm,
            sector: cleanSector,
            elapsedMs: tokenCheck.elapsedMs,
          });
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
          tokenCheck.payload.iat + getMaxRunDurationMs(tokenCheck.payload.mode),
          payloadHash
        );
        if (nonceCheck.ok === false) {
          const code: ApiErrorCode =
            nonceCheck.reason === 'payload_mismatch' ? 'TELEMETRY_BOUNDS' : 'ALREADY_SETTLED';
          reject(
            409,
            code,
            nonceCheck.reason === 'payload_mismatch'
              ? 'Run telemetry does not match the score submitted for this run.'
              : 'This run has already been settled.'
          );
          return;
        }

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
          reject(404, 'USER_NOT_FOUND', 'Account not found.');
          return;
        }

        recordSettlementOutcome(true);
        recordRaceDuration(tokenCheck.elapsedMs);
        res.json(settled);
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 409) {
          recordSettlementOutcome(false, 'SERVER_ERROR');
          res.status(409).json({
            error: 'Run settlement conflicted with another update. Please retry.',
            code: 'SERVER_ERROR',
          });
          return;
        }
        recordSettlementOutcome(false, 'SERVER_ERROR');
        logError('run_settle_error', { err }, req);
        res.status(500).json({ error: 'Unable to settle run rewards right now.', code: 'SERVER_ERROR' });
      }
    }
  );

  router.get('/leaderboard', leaderboardLimiter, optionalAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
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
      logError('leaderboard_fetch_error', { err }, req);
      res.status(500).json({ error: 'Unable to load leaderboard right now.', code: 'SERVER_ERROR' });
    }
  });

  router.get('/ghost', leaderboardLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawMode as SoloGameMode)
        ? (rawMode as SoloGameMode)
        : 'classic';
      const rawCar = typeof req.query.car === 'string' ? req.query.car : undefined;
      const ghost = await getTopGhostReplay(gameMode, rawCar);
      res.json({ ghost });
    } catch (err) {
      logError('ghost_fetch_error', { err }, req);
      res.status(500).json({ error: 'Unable to load ghost replay.', code: 'SERVER_ERROR' });
    }
  });

  router.post(
    '/leaderboard',
    runActionLimiter,
    requireAuth,
    suspiciousRunLimiter,
    async (req: AuthenticatedRequest, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const reject = (status: number, code: ApiErrorCode, error: string, extra?: Record<string, unknown>) => {
        recordTokenRejection(code);
        logWarn('leaderboard_rejected', { userId: req.user?.id, code, error, ...extra }, req);
        res.status(status).json({ error, code });
      };

      try {
        if (!req.user) {
          reject(401, 'AUTH_REQUIRED', 'Authentication required.');
          return;
        }
        const dbUser = req.dbUser ?? (await findUserById(req.user.id));
        if (!dbUser) {
          reject(401, 'USER_NOT_FOUND', 'Account not found.');
          return;
        }

        const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
        if (!VALID_CAR_IDS.has(carSpec)) {
          reject(400, 'CAR_MISMATCH', 'Invalid car specification.');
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
          reject(400, 'TELEMETRY_BOUNDS', `Invalid score submission payload (${invalidField}).`);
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
          reject(403, tokenCheck.code, tokenCheck.error);
          return;
        }
        const expectedMode = tokenCheck.payload.mp ? 'multiplayer' : 'solo';
        if (tokenCheck.payload.car !== carSpec || mode !== expectedMode) {
          reject(403, 'CAR_MISMATCH', 'Score submission does not match the started run.');
          return;
        }
        if (tokenCheck.payload.mode !== gameMode) {
          reject(403, 'MODE_MISMATCH', 'Score game mode does not match the started run.');
          return;
        }

        if (!tokenCheck.payload.mp && !(await isActiveSoloRunNonce(dbUser.id, tokenCheck.payload.nonce))) {
          reject(409, 'RUN_TOKEN_REPLACED', 'Run token has been replaced by a newer run or expired.');
          return;
        }

        const garage = extractCloudGarage(dbUser);
        if (!garage.unlockedCars.includes(carSpec)) {
          reject(403, 'CAR_LOCKED', 'Vehicle is not unlocked on this account.');
          return;
        }
        const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

        if (!upgradesMatchTuple(authoritativeUpgrades, tokenCheck.payload.up)) {
          reject(
            409,
            'UPGRADES_MISMATCH',
            'Vehicle upgrades changed after race start, so this run cannot be ranked.',
            { carSpec, tokenUpgrades: tokenCheck.payload.up, currentUpgrades: authoritativeUpgrades }
          );
          return;
        }

        if (tokenCheck.payload.mp) {
          const mpCheck = await verifyMultiplayerRun({
            userId: dbUser.id,
            roomCode: tokenCheck.payload.room,
            matchId: tokenCheck.payload.matchId,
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
            reject(403, 'MULTIPLAYER_UNVERIFIED', mpCheck.error);
            return;
          }
        }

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
          reject(400, metricsCheck.code, metricsCheck.error);
          return;
        }

        let ghostSamples: GhostSample[] | undefined;
        if (Array.isArray(req.body?.ghostSamples)) {
          const sanitized = sanitizeGhostSamples(req.body.ghostSamples);
          if (sanitized.length > 0) {
            ghostSamples = sanitized;
          }
        }

        if (mode === 'solo') {
          if (!ghostSamples || ghostSamples.length < 4) {
            reject(400, 'GHOST_INVALID', 'Ghost replay telemetry is required for ranked solo runs.');
            return;
          }
          const ghostCheck = validateGhostReplayConsistency({
            ghostSamples,
            carSpec,
            upgrades: authoritativeUpgrades,
            gameMode,
            elapsedMs: tokenCheck.elapsedMs,
            distanceKm: cleanDistanceKm,
            sector: cleanSector,
          });
          if (ghostCheck.ok === false) {
            reject(400, ghostCheck.code, ghostCheck.error);
            return;
          }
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
          tokenCheck.payload.iat + getMaxRunDurationMs(tokenCheck.payload.mode),
          payloadHash
        );
        if (nonceCheck.ok === false) {
          const code: ApiErrorCode =
            nonceCheck.reason === 'payload_mismatch' ? 'TELEMETRY_BOUNDS' : 'ALREADY_SETTLED';
          reject(
            409,
            code,
            nonceCheck.reason === 'payload_mismatch'
              ? 'Score submission does not match settled telemetry for this run.'
              : 'This run has already been submitted.'
          );
          return;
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
        logError('leaderboard_submit_error', { err }, req);
        res.status(500).json({ error: 'Unable to save score right now.', code: 'SERVER_ERROR' });
      }
    }
  );

  router.get('/rooms/:code', roomLookupLimiter, requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const code = String(req.params.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4,12}$/.test(code)) {
        res.json({ exists: false });
        return;
      }
      const info = await roomExistsShared(code);
      if (!info.exists) {
        res.json({ exists: false });
        return;
      }
      res.json({
        exists: true,
        joinable: info.status === 'LOBBY' && (info.playerCount ?? 0) < 4,
      });
    } catch (err) {
      logError('room_lookup_error', { err }, req);
      res.status(500).json({ error: 'Unable to check room right now.', code: 'SERVER_ERROR' });
    }
  });

  return router;
}
