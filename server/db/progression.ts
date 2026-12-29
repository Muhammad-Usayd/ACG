import type { InStatement, InValue } from '@libsql/client';
import {
  CAR_SPECS,
  CarCustomization,
  CarSpecId,
  VALID_CAR_IDS,
  getCarSpec,
  getCarUnlockCost,
  sanitizeCustomization,
} from '../../src/game/vehicles.ts';
import {
  CloudGarageState,
  GhostReplay,
  GhostSample,
  MISSION_CATALOG,
  MissionProgressView,
  ModeBestScores,
  RunSettlementResult,
  SoloGameMode,
  UPGRADE_DEFS,
  UpgradeKey,
  VALID_GAME_MODES,
  computeRunRewards,
  getDailyPeriodKey,
  getNextUpgradeCost,
  getWeeklyPeriodKey,
  isGrandmasterEligible,
  sanitizeGarageState,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from '../../src/game/progression.ts';
import {
  DbUser,
  OPTIMISTIC_WRITE_MAX_RETRIES,
  SETTLE_WRITE_MAX_RETRIES,
  StoredMissionsMap,
  encodeGhostPayload,
  extractDriverStats,
  extractMissionsView,
  extractModeBestScores,
  getDbClient,
  mergeUnlockedCars,
  parseGhostPayload,
  parseMissionsJson,
  parseStoredGarage,
  rowToDriverStats,
} from './client.ts';
import {
  GHOST_CACHE_TTL_MS,
  LEADERBOARD_CACHE_DISPLAY_LIMIT,
  LEADERBOARD_CACHE_TTL_MS,
  LeaderboardEntry,
  getBoundedCache,
  ghostCache,
  invalidateGhostCache,
  invalidateLeaderboardCacheForScore,
  leaderboardCache,
  makeGhostKey,
  makeLeaderboardKey,
  patchLeaderboardGrandmaster,
  setBoundedCache,
} from './cache.ts';
import {
  batchGetPublicAvatars,
  findUserById,
  getUserAvatar,
  getUserPublicAvatar,
  getUserSettings,
} from './users.ts';

export async function getUserGrandmasterSummary(user: DbUser) {
  const res = await getDbClient().execute({
    sql: 'SELECT garage_json, mode_bests_json, is_grandmaster FROM users WHERE id = ? LIMIT 1',
    args: [user.id],
  });
  const row = res.rows[0];
  const rawGarageJson =
    row && row.garage_json !== null && row.garage_json !== undefined
      ? String(row.garage_json)
      : user.garage_json;
  const rawModeBests =
    row && row.mode_bests_json !== null && row.mode_bests_json !== undefined
      ? String(row.mode_bests_json)
      : user.mode_bests_json;

  const rawGarage = parseStoredGarage(rawGarageJson);
  const unlockedCars = mergeUnlockedCars(rawGarage);
  const garage: CloudGarageState = {
    ...rawGarage,
    unlockedCars,
  };
  const modeBestScores = extractModeBestScores(rawModeBests);
  const isGrandmaster = row
    ? Number(row.is_grandmaster ?? 0) === 1
    : isGrandmasterEligible({
        unlockedCount: unlockedCars.length,
        totalCars: CAR_SPECS.length,
        modeBestScores,
      });

  return {
    garage,
    modeBestScores,
    isGrandmaster,
  };
}

export async function getFullUserPayload(user: DbUser) {
  const stats = extractDriverStats(user);
  const missions = extractMissionsView(user.missions_json);
  const rawGarage = parseStoredGarage(user.garage_json);
  const unlockedCars = mergeUnlockedCars(rawGarage);
  const garage: CloudGarageState = {
    ...rawGarage,
    unlockedCars,
  };
  const modeBestScores = extractModeBestScores(user.mode_bests_json);
  const isGrandmaster =
    user.is_grandmaster === 1 ||
    isGrandmasterEligible({
      unlockedCount: unlockedCars.length,
      totalCars: CAR_SPECS.length,
      modeBestScores,
    });
  const [avatar, settings] = await Promise.all([
    getUserAvatar(user.id),
    getUserSettings(user.id),
  ]);

  return {
    id: user.id,
    username: user.username,
    avatar,
    isFounder: Boolean(user.is_founder),
    credits: stats.credits,
    careerXp: stats.careerXp,
    stats,
    garage,
    missions,
    modeBestScores,
    isGrandmaster,
    settings,
  };
}

export async function saveUserGarageCosmetics(
  userId: number,
  selectedCar: CarSpecId,
  customizations: Record<string, CarCustomization>
): Promise<CloudGarageState | null> {
  const client = getDbClient();
  for (let attempt = 0; attempt < OPTIMISTIC_WRITE_MAX_RETRIES; attempt++) {
    const userRes = await client.execute({
      sql: 'SELECT garage_json FROM users WHERE id = ? LIMIT 1',
      args: [userId],
    });
    const row = userRes.rows[0];
    if (!row) return null;

    const rawGarageJson =
      row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null;
    const existing = parseStoredGarage(rawGarageJson);
    const effectiveUnlocked = mergeUnlockedCars(existing);
    const unlockedSet = new Set(effectiveUnlocked);

    const nextSelectedCar = unlockedSet.has(selectedCar) ? selectedCar : existing.selectedCar;
    const filteredCustomizations: Record<string, CarCustomization> = {
      ...existing.customizations,
    };
    for (const [carId, custom] of Object.entries(customizations)) {
      if (unlockedSet.has(carId) && VALID_CAR_IDS.has(carId)) {
        filteredCustomizations[carId] = custom;
      }
    }

    const clean = sanitizeGarageState({
      selectedCar: nextSelectedCar,
      customizations: filteredCustomizations,
      upgrades: existing.upgrades,
      unlockedCars: effectiveUnlocked,
    });

    const cleanJson = JSON.stringify(clean);
    if (rawGarageJson === cleanJson) {
      return clean;
    }

    const updateRes = await client.execute({
      sql: 'UPDATE users SET garage_json = ? WHERE id = ? AND garage_json IS ?',
      args: [cleanJson, userId, rawGarageJson],
    });
    if (Number(updateRes.rowsAffected ?? 0) > 0) {
      return clean;
    }
  }
  return null;
}

export async function unlockUserCar(
  userId: number,
  carSpec: CarSpecId
): Promise<
  | {
      ok: true;
      credits: number;
      garage: CloudGarageState;
      modeBestScores: ModeBestScores;
      isGrandmaster: boolean;
    }
  | { ok: false; status: number; error: string }
> {
  if (!VALID_CAR_IDS.has(carSpec)) {
    return { ok: false, status: 400, error: 'Invalid vehicle ID.' };
  }

  const client = getDbClient();
  for (let attempt = 0; attempt < OPTIMISTIC_WRITE_MAX_RETRIES; attempt++) {
    const res = await client.execute({
      sql: 'SELECT credits, garage_json, mode_bests_json FROM users WHERE id = ? LIMIT 1',
      args: [userId],
    });
    const row = res.rows[0];
    if (!row) {
      return { ok: false, status: 404, error: 'Account not found.' };
    }

    const currentCredits = Math.max(0, Math.floor(Number(row.credits ?? 0)));
    const rawGarageJson =
      row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null;
    const rawModeBestsJson =
      row.mode_bests_json !== null && row.mode_bests_json !== undefined
        ? String(row.mode_bests_json)
        : null;
    const garage = parseStoredGarage(rawGarageJson);
    const effectiveUnlocked = mergeUnlockedCars(garage);
    const unlockedSet = new Set(effectiveUnlocked);
    const modeBestScores = extractModeBestScores(rawModeBestsJson);

    if (unlockedSet.has(carSpec)) {
      const syncedGarage: CloudGarageState = { ...garage, unlockedCars: effectiveUnlocked };
      return {
        ok: true,
        credits: currentCredits,
        garage: syncedGarage,
        modeBestScores,
        isGrandmaster: isGrandmasterEligible({
          unlockedCount: effectiveUnlocked.length,
          totalCars: CAR_SPECS.length,
          modeBestScores,
        }),
      };
    }

    const cost = getCarUnlockCost(carSpec);
    if (currentCredits < cost) {
      return {
        ok: false,
        status: 400,
        error: `Need ${cost.toLocaleString()} CR to unlock ${getCarSpec(carSpec).name}.`,
      };
    }

    const nextCredits = currentCredits - cost;
    const nextUnlocked = Array.from(new Set([...effectiveUnlocked, carSpec]));
    const nextGarage: CloudGarageState = {
      ...garage,
      unlockedCars: nextUnlocked,
    };
    const isGrandmaster = isGrandmasterEligible({
      unlockedCount: nextUnlocked.length,
      totalCars: CAR_SPECS.length,
      modeBestScores,
    });

    const updateRes = await client.execute({
      sql: `UPDATE users
            SET credits = ?, garage_json = ?, is_grandmaster = ?
            WHERE id = ? AND credits = ? AND garage_json IS ? AND mode_bests_json IS ?`,
      args: [
        nextCredits,
        JSON.stringify(nextGarage),
        isGrandmaster ? 1 : 0,
        userId,
        currentCredits,
        rawGarageJson,
        rawModeBestsJson,
      ],
    });
    if (Number(updateRes.rowsAffected ?? 0) > 0) {
      if (isGrandmaster) {
        patchLeaderboardGrandmaster(userId, true);
      }
      return {
        ok: true,
        credits: nextCredits,
        garage: nextGarage,
        modeBestScores,
        isGrandmaster,
      };
    }
  }

  return { ok: false, status: 409, error: 'Garage changed concurrently. Please try again.' };
}

export async function purchaseUserUpgrade(
  userId: number,
  carSpec: CarSpecId,
  upgradeKey: UpgradeKey
): Promise<
  | { ok: true; credits: number; garage: CloudGarageState }
  | { ok: false; status: number; error: string }
> {
  if (!VALID_CAR_IDS.has(carSpec)) {
    return { ok: false, status: 400, error: 'Invalid vehicle ID.' };
  }
  if (!UPGRADE_DEFS.some((u) => u.key === upgradeKey)) {
    return { ok: false, status: 400, error: 'Invalid upgrade category.' };
  }

  const client = getDbClient();
  for (let attempt = 0; attempt < OPTIMISTIC_WRITE_MAX_RETRIES; attempt++) {
    const res = await client.execute({
      sql: 'SELECT credits, garage_json FROM users WHERE id = ? LIMIT 1',
      args: [userId],
    });
    const row = res.rows[0];
    if (!row) {
      return { ok: false, status: 404, error: 'Account not found.' };
    }

    const currentCredits = Math.max(0, Math.floor(Number(row.credits ?? 0)));
    const rawGarageJson =
      row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null;
    const garage = parseStoredGarage(rawGarageJson);
    const effectiveUnlocked = mergeUnlockedCars(garage);
    if (!effectiveUnlocked.includes(carSpec)) {
      return { ok: false, status: 400, error: 'Unlock this vehicle before upgrading it.' };
    }
    garage.unlockedCars = effectiveUnlocked;

    const carUp = sanitizeUpgrades(garage.upgrades[carSpec]);
    const currentStage = carUp[upgradeKey];
    const cost = getNextUpgradeCost(currentStage);

    if (cost === null) {
      return { ok: false, status: 400, error: 'That component is already at Stage 3 max.' };
    }
    if (currentCredits < cost) {
      return {
        ok: false,
        status: 400,
        error: `Need ${cost.toLocaleString()} CR to install this stage.`,
      };
    }

    const nextCredits = currentCredits - cost;
    carUp[upgradeKey] = currentStage + 1;
    garage.upgrades[carSpec] = carUp;

    const updateRes = await client.execute({
      sql: `UPDATE users
            SET credits = ?, garage_json = ?
            WHERE id = ? AND credits = ? AND garage_json IS ?`,
      args: [nextCredits, JSON.stringify(garage), userId, currentCredits, rawGarageJson],
    });
    if (Number(updateRes.rowsAffected ?? 0) > 0) {
      return { ok: true, credits: nextCredits, garage };
    }
  }

  return { ok: false, status: 409, error: 'Garage changed concurrently. Please try again.' };
}

export async function settleUserRun(params: {
  userId: number;
  runKey: string;
  carSpec?: string;
  gameMode?: SoloGameMode;
  score: number;
  distanceKm: number;
  sector?: number;
  peakSpeedKmh?: number;
  nearMisses: number;
  takedowns: number;
  bossesDefeated: number;
  isMultiplayer: boolean;
}): Promise<RunSettlementResult | null> {
  const now = new Date();
  const nowMs = now.getTime();
  const dailyKey = getDailyPeriodKey(now);
  const weeklyKey = getWeeklyPeriodKey(now);
  const cleanKey = params.runKey.trim().slice(0, 120);
  const cleanCarSpec =
    params.carSpec && VALID_CAR_IDS.has(params.carSpec) ? params.carSpec : 'apex';
  const cleanGameMode: SoloGameMode =
    params.gameMode && VALID_GAME_MODES.has(params.gameMode) ? params.gameMode : 'classic';
  const cleanMode = params.isMultiplayer ? 'multiplayer' : 'solo';
  const cleanScore = Math.max(0, Math.floor(params.score));
  const cleanDistance = Math.max(0, Number(params.distanceKm.toFixed(2)));
  const cleanSector = Math.max(1, Math.floor(params.sector ?? 1));
  const cleanPeakSpeed = Math.max(0, Math.floor(params.peakSpeedKmh ?? 0));
  const cleanNearMisses = Math.max(0, Math.floor(params.nearMisses));
  const cleanTakedowns = Math.max(0, Math.floor(params.takedowns));
  const cleanBosses = Math.max(0, Math.floor(params.bossesDefeated));

  const { raceCredits, xpEarned } = computeRunRewards({
    score: cleanScore,
    distanceKm: cleanDistance,
    nearMisses: cleanNearMisses,
    takedowns: cleanTakedowns,
    bossesDefeated: cleanBosses,
    isMultiplayer: params.isMultiplayer,
  });

  const client = getDbClient();
  for (let attempt = 0; attempt < SETTLE_WRITE_MAX_RETRIES; attempt++) {
    const readStmts: InStatement[] = [
      {
        sql: `SELECT id, credits, career_xp, total_distance_km, total_takedowns,
                     total_near_misses, total_bosses, total_runs, best_score, missions_json
              FROM users WHERE id = ? LIMIT 1`,
        args: [params.userId],
      },
    ];
    if (cleanKey) {
      readStmts.push({
        sql: 'SELECT 1 FROM settled_runs WHERE run_key = ? LIMIT 1',
        args: [cleanKey],
      });
    }

    const readResults = await client.batch(readStmts, 'read');
    const userRow = readResults[0]?.rows[0];
    if (!userRow) return null;

    const rawMissionsJson =
      userRow.missions_json !== null && userRow.missions_json !== undefined
        ? String(userRow.missions_json)
        : null;

    const alreadySettled = cleanKey ? (readResults[1]?.rows.length ?? 0) > 0 : false;
    if (alreadySettled) {
      return {
        raceCredits: 0,
        missionCredits: 0,
        totalCreditsEarned: 0,
        xpEarned: 0,
        completedMissions: [],
        stats: rowToDriverStats(userRow),
        missions: extractMissionsView(rawMissionsJson, now),
      };
    }

    const prevMissionsMap = parseMissionsJson(rawMissionsJson);
    const nextMissionsMap = Object.create(null) as StoredMissionsMap;
    let missionCredits = 0;
    const completedMissions: string[] = [];
    const missionsView: MissionProgressView[] = [];

    for (const def of MISSION_CATALOG) {
      const periodKey = def.cadence === 'daily' ? dailyKey : weeklyKey;
      const mapKey = `${def.id}:${periodKey}`;
      const prev = prevMissionsMap[mapKey] ?? { p: 0, c: 0 as 0 | 1, r: 0 as 0 | 1 };

      let delta = 0;
      if (def.metric === 'nearMisses') delta = cleanNearMisses;
      else if (def.metric === 'distanceKm') delta = cleanDistance;
      else if (def.metric === 'takedowns') delta = cleanTakedowns;
      else if (def.metric === 'bosses') delta = cleanBosses;
      else if (def.metric === 'runs') delta = 1;

      const rawNextProgress = Math.min(def.target, prev.p + Math.max(0, delta));
      const nextProgress =
        def.metric === 'distanceKm'
          ? Number(rawNextProgress.toFixed(2))
          : Math.floor(rawNextProgress);
      const nowCompleted = prev.c === 1 || nextProgress >= def.target;
      let rewardClaimed = prev.r === 1;

      if (nowCompleted && !rewardClaimed) {
        rewardClaimed = true;
        missionCredits += def.rewardCredits;
        completedMissions.push(def.title);
      }

      nextMissionsMap[mapKey] = {
        p: nextProgress,
        c: nowCompleted ? 1 : 0,
        r: rewardClaimed ? 1 : 0,
      };

      missionsView.push({
        ...def,
        progress: nextProgress,
        completed: nowCompleted,
        periodKey,
      });
    }

    const totalCreditsEarned = Math.max(0, raceCredits + missionCredits);
    const nextMissionsJson = JSON.stringify(nextMissionsMap);

    const updateSql = cleanKey
      ? `UPDATE users
         SET credits = credits + ?,
             career_xp = career_xp + ?,
             total_distance_km = ROUND(total_distance_km + ?, 2),
             total_takedowns = total_takedowns + ?,
             total_near_misses = total_near_misses + ?,
             total_bosses = total_bosses + ?,
             total_runs = total_runs + 1,
             best_score = MAX(best_score, ?),
             missions_json = ?
         WHERE id = ? AND missions_json IS ?
           AND NOT EXISTS (SELECT 1 FROM settled_runs WHERE run_key = ?)`
      : `UPDATE users
         SET credits = credits + ?,
             career_xp = career_xp + ?,
             total_distance_km = ROUND(total_distance_km + ?, 2),
             total_takedowns = total_takedowns + ?,
             total_near_misses = total_near_misses + ?,
             total_bosses = total_bosses + ?,
             total_runs = total_runs + 1,
             best_score = MAX(best_score, ?),
             missions_json = ?
         WHERE id = ? AND missions_json IS ?`;

    const updateArgs: InValue[] = [
      totalCreditsEarned,
      Math.max(0, xpEarned),
      cleanDistance,
      cleanTakedowns,
      cleanNearMisses,
      cleanBosses,
      cleanScore,
      nextMissionsJson,
      params.userId,
      rawMissionsJson,
    ];
    if (cleanKey) {
      updateArgs.push(cleanKey);
    }

    const writeStmts: InStatement[] = [{ sql: updateSql, args: updateArgs }];
    if (cleanKey) {
      writeStmts.push({
        sql: `INSERT INTO settled_runs (
                run_key, user_id, car_spec, mode, game_mode, score, distance_km,
                sector, peak_speed_kmh, near_misses, takedowns, bosses_defeated,
                race_credits, mission_credits, xp_earned, created_at
              )
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE changes() = 1`,
        args: [
          cleanKey,
          params.userId,
          cleanCarSpec,
          cleanMode,
          cleanGameMode,
          cleanScore,
          cleanDistance,
          cleanSector,
          cleanPeakSpeed,
          cleanNearMisses,
          cleanTakedowns,
          cleanBosses,
          raceCredits,
          missionCredits,
          xpEarned,
          nowMs,
        ],
      });
    }
    writeStmts.push({
      sql: `SELECT id, credits, career_xp, total_distance_km, total_takedowns,
                   total_near_misses, total_bosses, total_runs, best_score, missions_json
            FROM users WHERE id = ? LIMIT 1`,
      args: [params.userId],
    });

    try {
      const batchRes = await client.batch(writeStmts, 'write');
      const updatedCount = Number(batchRes[0]?.rowsAffected ?? 0);
      if (updatedCount > 0) {
        const freshRow = batchRes[batchRes.length - 1]?.rows[0];
        return {
          raceCredits,
          missionCredits,
          totalCreditsEarned,
          xpEarned,
          completedMissions,
          stats: freshRow ? rowToDriverStats(freshRow) : rowToDriverStats(userRow),
          missions: missionsView,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cleanKey && /UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
        const fresh = await findUserById(params.userId);
        if (!fresh) return null;
        return {
          raceCredits: 0,
          missionCredits: 0,
          totalCreditsEarned: 0,
          xpEarned: 0,
          completedMissions: [],
          stats: extractDriverStats(fresh),
          missions: extractMissionsView(fresh.missions_json, now),
        };
      }
      throw err;
    }
  }

  throw Object.assign(
    new Error('Run settlement collided with a concurrent update. Please try again.'),
    { status: 409 }
  );
}

export async function insertScore(params: {
  userId: number;
  username: string;
  carSpec: string;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  mode: 'solo' | 'multiplayer';
  gameMode: SoloGameMode;
  ghostCustomization?: CarCustomization;
  ghostSamples?: GhostSample[];
}): Promise<{ id: number; updated: boolean }> {
  const client = getDbClient();
  const now = Date.now();
  const upsertRes = await client.execute({
    sql: `INSERT INTO scores (
            user_id, username, car_spec, score, distance_km, sector,
            peak_speed_kmh, near_misses, takedowns, mode, game_mode, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, mode, game_mode, car_spec) DO UPDATE SET
            username = excluded.username,
            score = excluded.score,
            distance_km = excluded.distance_km,
            sector = excluded.sector,
            peak_speed_kmh = excluded.peak_speed_kmh,
            near_misses = excluded.near_misses,
            takedowns = excluded.takedowns,
            created_at = excluded.created_at
          WHERE excluded.score > scores.score
          RETURNING id`,
    args: [
      params.userId,
      params.username,
      params.carSpec,
      params.score,
      params.distanceKm,
      params.sector,
      params.peakSpeedKmh,
      params.nearMisses,
      params.takedowns,
      params.mode,
      params.gameMode,
      now,
    ],
  });

  const row = upsertRes.rows[0];
  if (!row) {
    return { id: 0, updated: false };
  }
  const rowId = Number(row.id);

  let ghostJson: string | null = null;
  if (params.mode === 'solo' && params.ghostSamples && params.ghostSamples.length >= 4) {
    const cleanSamples = sanitizeGhostSamples(params.ghostSamples);
    if (cleanSamples.length >= 4) {
      const cleanCustom = sanitizeCustomization(
        params.ghostCustomization,
        getCarSpec(params.carSpec).defaultCustomization
      );
      ghostJson = encodeGhostPayload(cleanCustom, cleanSamples);
    }
  }

  const followUp: InStatement[] = [
    {
      sql: 'UPDATE users SET best_score = MAX(best_score, ?) WHERE id = ? AND best_score < ?',
      args: [params.score, params.userId, params.score],
    },
  ];
  if (ghostJson) {
    followUp.push({
      sql: `INSERT INTO score_ghosts (score_id, ghost_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(score_id) DO UPDATE SET ghost_json = excluded.ghost_json, updated_at = excluded.updated_at`,
      args: [rowId, ghostJson, now],
    });
  }

  await client.batch(followUp, 'write');

  if (params.mode === 'solo') {
    for (let attempt = 0; attempt < OPTIMISTIC_WRITE_MAX_RETRIES; attempt++) {
      const userRes = await client.execute({
        sql: 'SELECT garage_json, mode_bests_json, is_grandmaster FROM users WHERE id = ? LIMIT 1',
        args: [params.userId],
      });
      const userRow = userRes.rows[0];
      if (!userRow) break;

      const rawModeBests =
        userRow.mode_bests_json !== null && userRow.mode_bests_json !== undefined
          ? String(userRow.mode_bests_json)
          : null;
      const rawGarageJson =
        userRow.garage_json !== null && userRow.garage_json !== undefined
          ? String(userRow.garage_json)
          : null;

      const modeBests = extractModeBestScores(rawModeBests);
      if (params.score <= modeBests[params.gameMode]) {
        break;
      }

      modeBests[params.gameMode] = params.score;
      const garage = parseStoredGarage(rawGarageJson);
      const unlockedCount = mergeUnlockedCars(garage).length;
      const isGm = isGrandmasterEligible({
        unlockedCount,
        totalCars: CAR_SPECS.length,
        modeBestScores: modeBests,
      });

      const updateRes = await client.execute({
        sql: `UPDATE users
              SET mode_bests_json = ?, is_grandmaster = ?
              WHERE id = ? AND mode_bests_json IS ? AND garage_json IS ?`,
        args: [JSON.stringify(modeBests), isGm ? 1 : 0, params.userId, rawModeBests, rawGarageJson],
      });
      if (Number(updateRes.rowsAffected ?? 0) > 0) {
        if (isGm !== (Number(userRow.is_grandmaster ?? 0) === 1)) {
          patchLeaderboardGrandmaster(params.userId, isGm);
        }
        break;
      }
    }
  }

  invalidateLeaderboardCacheForScore({
    mode: params.mode,
    gameMode: params.gameMode,
    carSpec: params.carSpec,
    newScore: params.score,
    userId: params.userId,
  });
  if (ghostJson) {
    invalidateGhostCache(params.gameMode, params.carSpec, params.score);
  }

  return { id: rowId, updated: true };
}

function buildLeaderboardFilter(
  carFilter: string,
  modeFilter: string
): { whereClause: string; args: InValue[] } {
  const conditions: string[] = [];
  const args: InValue[] = [];

  if (modeFilter === 'multiplayer') {
    conditions.push("mode = 'multiplayer'");
  } else if (VALID_GAME_MODES.has(modeFilter as SoloGameMode)) {
    conditions.push("mode = 'solo' AND game_mode = ?");
    args.push(modeFilter);
  }

  if (carFilter.startsWith('class:')) {
    const classId = carFilter.slice(6);
    const matchingIds = CAR_SPECS.filter((c) => c.carClass === classId).map((c) => c.id);
    if (matchingIds.length > 0) {
      conditions.push(`car_spec IN (${matchingIds.map(() => '?').join(', ')})`);
      args.push(...matchingIds);
    }
  } else if (carFilter !== 'all') {
    conditions.push('car_spec = ?');
    args.push(carFilter);
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    args,
  };
}

async function fetchUserLeaderboardEntry(
  currentUserId: number,
  whereClause: string,
  filterArgs: InValue[]
): Promise<LeaderboardEntry | null> {
  const userWhereClause = whereClause
    ? `${whereClause} AND user_id = ?`
    : 'WHERE user_id = ?';
  const rankWhereClause = whereClause
    ? `${whereClause} AND score > mb.score`
    : 'WHERE score > mb.score';

  const res = await getDbClient().execute({
    sql: `WITH my_best AS (
            SELECT user_id, username, car_spec, score, distance_km, sector,
                   peak_speed_kmh, near_misses, takedowns, mode, game_mode, created_at
            FROM scores
            ${userWhereClause}
            ORDER BY score DESC, created_at DESC
            LIMIT 1
          )
          SELECT mb.user_id, mb.username,
                 COALESCE(u.career_xp, 0) AS career_xp,
                 COALESCE(u.is_grandmaster, 0) AS is_grandmaster,
                 COALESCE(u.is_founder, 0) AS is_founder,
                 mb.car_spec, mb.score, mb.distance_km, mb.sector,
                 mb.peak_speed_kmh, mb.near_misses, mb.takedowns, mb.mode, mb.game_mode, mb.created_at,
                 (SELECT COUNT(DISTINCT user_id) + 1 FROM scores ${rankWhereClause}) AS rank
          FROM my_best mb
          LEFT JOIN users u ON u.id = mb.user_id`,
    args: [...filterArgs, currentUserId, ...filterArgs],
  });

  const row = res.rows[0];
  if (!row) return null;
  const uid = Number(row.user_id);
  const gm = String(row.game_mode ?? 'classic');
  const avatar = await getUserPublicAvatar(uid);

  return {
    rank: Number(row.rank),
    userId: uid,
    username: String(row.username),
    avatar,
    isFounder: Number(row.is_founder ?? 0) === 1,
    carSpec: String(row.car_spec),
    score: Number(row.score),
    distanceKm: Number(row.distance_km),
    sector: Number(row.sector),
    peakSpeedKmh: Number(row.peak_speed_kmh),
    nearMisses: Number(row.near_misses),
    takedowns: Number(row.takedowns),
    mode: String(row.mode) === 'multiplayer' ? 'multiplayer' : 'solo',
    gameMode: VALID_GAME_MODES.has(gm as SoloGameMode) ? (gm as SoloGameMode) : 'classic',
    careerXp: Number(row.career_xp ?? 0),
    isGrandmaster: Number(row.is_grandmaster ?? 0) === 1,
    createdAt: Number(row.created_at),
  };
}

export async function getLeaderboardData(
  carFilter: string,
  modeFilter: string,
  currentUserId: number | null,
  limit = 25
): Promise<{
  entries: LeaderboardEntry[];
  myEntry: LeaderboardEntry | null;
  totalPlayers: number;
}> {
  const safeLimit = Math.max(1, Math.min(LEADERBOARD_CACHE_DISPLAY_LIMIT, Math.floor(limit)));
  const cacheKey = makeLeaderboardKey(carFilter, modeFilter);
  const now = Date.now();
  const { whereClause, args } = buildLeaderboardFilter(carFilter, modeFilter);

  const cached = getBoundedCache(leaderboardCache, cacheKey);
  if (cached && cached.expiresAt > now) {
    const sliced = cached.entries.slice(0, safeLimit);
    const avatarMap = await batchGetPublicAvatars(sliced.map((e) => e.userId));
    const entries: LeaderboardEntry[] = sliced.map((e) => ({
      ...e,
      avatar: avatarMap.get(e.userId) ?? null,
    }));

    let myEntry: LeaderboardEntry | null = null;
    if (currentUserId !== null) {
      const cachedMe = cached.entries.find((e) => e.userId === currentUserId);
      if (cachedMe) {
        const myAvatar = avatarMap.has(currentUserId)
          ? avatarMap.get(currentUserId) ?? null
          : await getUserPublicAvatar(currentUserId);
        myEntry = { ...cachedMe, avatar: myAvatar };
      } else {
        myEntry = await fetchUserLeaderboardEntry(currentUserId, whereClause, args);
      }
    }

    return {
      entries,
      myEntry,
      totalPlayers: cached.totalPlayers,
    };
  }

  const fetchLimit = Math.max(safeLimit, LEADERBOARD_CACHE_DISPLAY_LIMIT);
  const [rowsRes, countRes] = await getDbClient().batch(
    [
      {
        sql: `WITH ranked AS (
                SELECT
                  user_id, username, car_spec, score, distance_km, sector,
                  peak_speed_kmh, near_misses, takedowns, mode, game_mode, created_at,
                  ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY score DESC, created_at DESC) AS rn
                FROM scores
                ${whereClause}
              )
              SELECT r.user_id, r.username,
                     COALESCE(u.career_xp, 0) AS career_xp,
                     COALESCE(u.is_grandmaster, 0) AS is_grandmaster,
                     COALESCE(u.is_founder, 0) AS is_founder,
                     r.car_spec, r.score, r.distance_km, r.sector,
                     r.peak_speed_kmh, r.near_misses, r.takedowns, r.mode, r.game_mode, r.created_at,
                     RANK() OVER (ORDER BY r.score DESC) AS rank
              FROM ranked r
              LEFT JOIN users u ON u.id = r.user_id
              WHERE r.rn = 1
              ORDER BY r.score DESC, r.created_at DESC
              LIMIT ?`,
        args: [...args, fetchLimit],
      },
      {
        sql: `SELECT COUNT(DISTINCT user_id) AS total FROM scores ${whereClause}`,
        args,
      },
    ],
    'read'
  );

  const totalPlayers = Number(countRes.rows[0]?.total ?? rowsRes.rows.length);
  const bareEntries: Omit<LeaderboardEntry, 'avatar'>[] = rowsRes.rows.map((row) => {
    const gm = String(row.game_mode ?? 'classic');
    return {
      rank: Number(row.rank),
      userId: Number(row.user_id),
      username: String(row.username),
      isFounder: Number(row.is_founder ?? 0) === 1,
      carSpec: String(row.car_spec),
      score: Number(row.score),
      distanceKm: Number(row.distance_km),
      sector: Number(row.sector),
      peakSpeedKmh: Number(row.peak_speed_kmh),
      nearMisses: Number(row.near_misses),
      takedowns: Number(row.takedowns),
      mode: String(row.mode) === 'multiplayer' ? 'multiplayer' : 'solo',
      gameMode: VALID_GAME_MODES.has(gm as SoloGameMode) ? (gm as SoloGameMode) : 'classic',
      careerXp: Number(row.career_xp ?? 0),
      isGrandmaster: Number(row.is_grandmaster ?? 0) === 1,
      createdAt: Number(row.created_at),
    };
  });

  setBoundedCache(leaderboardCache, cacheKey, {
    expiresAt: now + LEADERBOARD_CACHE_TTL_MS,
    carFilter,
    modeFilter,
    entries: bareEntries,
    totalPlayers,
  });

  const sliced = bareEntries.slice(0, safeLimit);
  const avatarMap = await batchGetPublicAvatars(sliced.map((e) => e.userId));
  const entries: LeaderboardEntry[] = sliced.map((e) => ({
    ...e,
    avatar: avatarMap.get(e.userId) ?? null,
  }));

  let myEntry: LeaderboardEntry | null = null;
  if (currentUserId !== null) {
    const foundMe = bareEntries.find((e) => e.userId === currentUserId);
    if (foundMe) {
      const myAvatar = avatarMap.has(currentUserId)
        ? avatarMap.get(currentUserId) ?? null
        : await getUserPublicAvatar(currentUserId);
      myEntry = { ...foundMe, avatar: myAvatar };
    } else {
      myEntry = await fetchUserLeaderboardEntry(currentUserId, whereClause, args);
    }
  }

  return {
    entries,
    myEntry,
    totalPlayers,
  };
}

export async function getTopGhostReplay(
  gameMode: SoloGameMode,
  carSpec?: string
): Promise<GhostReplay | null> {
  const validCar = carSpec && VALID_CAR_IDS.has(carSpec) ? carSpec : undefined;
  const cacheKey = makeGhostKey(gameMode, validCar);
  const now = Date.now();
  const cached = getBoundedCache(ghostCache, cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.ghost;
  }

  const client = getDbClient();
  const tryQuery = async (filterByCar: boolean): Promise<GhostReplay | null> => {
    const sql = filterByCar
      ? `SELECT s.username, s.car_spec, s.score, s.game_mode, sg.ghost_json
         FROM scores s
         INNER JOIN score_ghosts sg ON sg.score_id = s.id
         WHERE s.mode = 'solo' AND s.game_mode = ? AND s.car_spec = ?
         ORDER BY s.score DESC, s.id DESC
         LIMIT 1`
      : `SELECT s.username, s.car_spec, s.score, s.game_mode, sg.ghost_json
         FROM scores s
         INNER JOIN score_ghosts sg ON sg.score_id = s.id
         WHERE s.mode = 'solo' AND s.game_mode = ?
         ORDER BY s.score DESC, s.id DESC
         LIMIT 1`;
    const args: InValue[] = filterByCar && validCar ? [gameMode, validCar] : [gameMode];
    const res = await client.execute({ sql, args });
    const row = res.rows[0];
    if (!row || !row.ghost_json) return null;

    const specId = String(row.car_spec);
    const parsed = parseGhostPayload(String(row.ghost_json), specId);
    if (!parsed) return null;

    return {
      username: String(row.username),
      carSpec: VALID_CAR_IDS.has(specId) ? specId : 'apex',
      customization: parsed.customization,
      score: Number(row.score),
      gameMode,
      samples: parsed.samples,
    };
  };

  let ghost: GhostReplay | null = null;
  if (validCar) {
    ghost = await tryQuery(true);
  }
  if (!ghost) {
    ghost = await tryQuery(false);
  }

  setBoundedCache(ghostCache, cacheKey, {
    expiresAt: now + GHOST_CACHE_TTL_MS,
    ghost,
    score: ghost?.score ?? 0,
  });
  return ghost;
}
