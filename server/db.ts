import { createClient, type Client, type InValue, type Row } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import {
  CAR_SPECS,
  CarCustomization,
  CarSpecId,
  STARTER_CAR_IDS,
  VALID_CAR_IDS,
  getCarSpec,
  getCarUnlockCost,
  sanitizeCustomization,
} from '../src/game/vehicles.ts';
import {
  CloudGarageState,
  DriverStats,
  EMPTY_DRIVER_STATS,
  EMPTY_MODE_BEST_SCORES,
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
} from '../src/game/progression.ts';

export interface DbUser {
  id: number;
  username: string;
  username_lower: string;
  password_hash: string;
  avatar: string | null;
  credits: number;
  career_xp: number;
  total_distance_km: number;
  total_takedowns: number;
  total_near_misses: number;
  total_bosses: number;
  total_runs: number;
  best_score: number;
  garage_json: string | null;
  created_at: number;
}

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  username: string;
  avatar: string | null;
  carSpec: string;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  mode: string;
  gameMode: SoloGameMode;
  careerXp: number;
  isGrandmaster: boolean;
  createdAt: number;
}

// Short-lived bounded in-memory caches to keep Turso row reads low
const LEADERBOARD_CACHE_TTL_MS = 20_000;
const GHOST_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 80;

interface CachedLeaderboard {
  expiresAt: number;
  entries: LeaderboardEntry[];
  totalPlayers: number;
}

interface CachedGhost {
  expiresAt: number;
  ghost: GhostReplay | null;
}

const leaderboardCache = new Map<string, CachedLeaderboard>();
const ghostCache = new Map<string, CachedGhost>();

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function invalidateLeaderboardCache(): void {
  leaderboardCache.clear();
}

export function invalidateGhostCache(gameMode?: SoloGameMode, carSpec?: string): void {
  if (!gameMode) {
    ghostCache.clear();
    return;
  }
  const prefix = `${gameMode}:`;
  for (const key of ghostCache.keys()) {
    if (key.startsWith(prefix)) {
      ghostCache.delete(key);
    }
  }
  if (carSpec) {
    ghostCache.delete(`${gameMode}:${carSpec}`);
  }
}

function createLocalDbClient(): Client {
  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return createClient({
    url: `file:${path.join(dataDir, 'redline.db')}`,
  });
}

function createDbClient(): { client: Client; isRemote: boolean } {
  const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
  const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();

  if (tursoUrl) {
    return {
      client: createClient({
        url: tursoUrl,
        authToken: tursoAuthToken || undefined,
      }),
      isRemote: true,
    };
  }

  return { client: createLocalDbClient(), isRemote: false };
}

let { client, isRemote: isRemoteDb } = createDbClient();

const USER_SELECT_COLS = `
  id, username, username_lower, password_hash, avatar,
  credits, career_xp, total_distance_km, total_takedowns,
  total_near_misses, total_bosses, total_runs, best_score,
  garage_json, created_at
`;

async function runSchemaInit(): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      username_lower TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      avatar TEXT,
      credits INTEGER NOT NULL DEFAULT 0,
      career_xp INTEGER NOT NULL DEFAULT 0,
      total_distance_km REAL NOT NULL DEFAULT 0,
      total_takedowns INTEGER NOT NULL DEFAULT 0,
      total_near_misses INTEGER NOT NULL DEFAULT 0,
      total_bosses INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0,
      best_score INTEGER NOT NULL DEFAULT 0,
      garage_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      car_spec TEXT NOT NULL,
      score INTEGER NOT NULL,
      distance_km REAL NOT NULL,
      sector INTEGER NOT NULL,
      peak_speed_kmh INTEGER NOT NULL,
      near_misses INTEGER NOT NULL,
      takedowns INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'solo',
      game_mode TEXT NOT NULL DEFAULT 'classic',
      ghost_json TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_missions (
      user_id INTEGER NOT NULL,
      mission_id TEXT NOT NULL,
      period_key TEXT NOT NULL,
      progress REAL NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      reward_claimed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, mission_id, period_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS settled_runs (
      run_key TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_scores_user_score ON scores(user_id, score DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_car_score ON scores(car_spec, score DESC);
  `);

  // Safe idempotent column migrations for existing databases
  const usersInfo = await client.execute('PRAGMA table_info(users)');
  const userCols = new Set(usersInfo.rows.map((r) => String(r.name)));
  const userMigrations: [string, string][] = [
    ['avatar', 'ALTER TABLE users ADD COLUMN avatar TEXT'],
    ['credits', 'ALTER TABLE users ADD COLUMN credits INTEGER NOT NULL DEFAULT 0'],
    ['career_xp', 'ALTER TABLE users ADD COLUMN career_xp INTEGER NOT NULL DEFAULT 0'],
    ['total_distance_km', 'ALTER TABLE users ADD COLUMN total_distance_km REAL NOT NULL DEFAULT 0'],
    ['total_takedowns', 'ALTER TABLE users ADD COLUMN total_takedowns INTEGER NOT NULL DEFAULT 0'],
    ['total_near_misses', 'ALTER TABLE users ADD COLUMN total_near_misses INTEGER NOT NULL DEFAULT 0'],
    ['total_bosses', 'ALTER TABLE users ADD COLUMN total_bosses INTEGER NOT NULL DEFAULT 0'],
    ['total_runs', 'ALTER TABLE users ADD COLUMN total_runs INTEGER NOT NULL DEFAULT 0'],
    ['best_score', 'ALTER TABLE users ADD COLUMN best_score INTEGER NOT NULL DEFAULT 0'],
    ['garage_json', 'ALTER TABLE users ADD COLUMN garage_json TEXT'],
  ];
  for (const [col, sql] of userMigrations) {
    if (!userCols.has(col)) {
      await client.execute(sql);
    }
  }

  const scoresInfo = await client.execute('PRAGMA table_info(scores)');
  const scoreCols = new Set(scoresInfo.rows.map((r) => String(r.name)));
  if (!scoreCols.has('game_mode')) {
    await client.execute("ALTER TABLE scores ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'");
  }
  if (!scoreCols.has('ghost_json')) {
    await client.execute('ALTER TABLE scores ADD COLUMN ghost_json TEXT');
  }

  await client.executeMultiple(`
    CREATE INDEX IF NOT EXISTS idx_scores_mode_car_score ON scores(game_mode, car_spec, score DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_solo_user_mode_score ON scores(mode, user_id, game_mode, score);
    CREATE INDEX IF NOT EXISTS idx_scores_user_car ON scores(user_id, car_spec);
    CREATE INDEX IF NOT EXISTS idx_scores_mode_score ON scores(mode, game_mode, score DESC);
  `);

  // One-time legacy index migration: only run full-table dedup scan if the new unique index is missing
  const idxCheck = await client.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_scores_user_mode_car_unique' LIMIT 1",
    args: [],
  });
  if (idxCheck.rows.length === 0) {
    await client.execute('DROP INDEX IF EXISTS idx_scores_user_mode_unique');
    await client.execute(`
      DELETE FROM scores
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, mode, game_mode, car_spec
                   ORDER BY score DESC, id DESC
                 ) AS rn
          FROM scores
        )
        WHERE rn = 1
      )
    `);
    await client.execute(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_scores_user_mode_car_unique ON scores(user_id, mode, game_mode, car_spec)'
    );
  }

  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
  `);
}

const REMOTE_INIT_TIMEOUT_MS = 10_000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function initDb(): Promise<void> {
  try {
    if (isRemoteDb) {
      await withTimeout(runSchemaInit(), REMOTE_INIT_TIMEOUT_MS, 'Remote Turso init');
      console.log('Database initialized (remote Turso).');
    } else {
      await runSchemaInit();
      console.log('Database initialized (local SQLite).');
    }
  } catch (err) {
    if (!isRemoteDb) {
      throw err;
    }
    console.warn(
      'Remote Turso database unreachable during startup; falling back to local SQLite:',
      err instanceof Error ? err.message : err
    );
    client = createLocalDbClient();
    isRemoteDb = false;
    await runSchemaInit();
    console.log('Database initialized (local SQLite fallback).');
  }
}

function mapUserRow(row: Row): DbUser {
  return {
    id: Number(row.id),
    username: String(row.username),
    username_lower: String(row.username_lower),
    password_hash: String(row.password_hash),
    avatar: row.avatar !== null && row.avatar !== undefined ? String(row.avatar) : null,
    credits: Number(row.credits ?? 0),
    career_xp: Number(row.career_xp ?? 0),
    total_distance_km: Number(row.total_distance_km ?? 0),
    total_takedowns: Number(row.total_takedowns ?? 0),
    total_near_misses: Number(row.total_near_misses ?? 0),
    total_bosses: Number(row.total_bosses ?? 0),
    total_runs: Number(row.total_runs ?? 0),
    best_score: Number(row.best_score ?? 0),
    garage_json: row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null,
    created_at: Number(row.created_at),
  };
}

export function extractDriverStats(user: DbUser): DriverStats {
  return {
    credits: Math.max(0, Math.floor(user.credits || 0)),
    careerXp: Math.max(0, Math.floor(user.career_xp || 0)),
    totalDistanceKm: Number((user.total_distance_km || 0).toFixed(2)),
    totalTakedowns: Math.max(0, Math.floor(user.total_takedowns || 0)),
    totalNearMisses: Math.max(0, Math.floor(user.total_near_misses || 0)),
    totalBosses: Math.max(0, Math.floor(user.total_bosses || 0)),
    totalRuns: Math.max(0, Math.floor(user.total_runs || 0)),
    bestScore: Math.max(0, Math.floor(user.best_score || 0)),
  };
}

export function extractCloudGarage(user: DbUser): CloudGarageState {
  if (!user.garage_json) {
    return sanitizeGarageState({});
  }
  try {
    return sanitizeGarageState(JSON.parse(user.garage_json));
  } catch {
    return sanitizeGarageState({});
  }
}

export async function findUserByUsernameLower(usernameLower: string): Promise<DbUser | undefined> {
  const result = await client.execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE username_lower = ?`,
    args: [usernameLower],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function findUserById(id: number): Promise<DbUser | undefined> {
  const result = await client.execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function createSessionRecord(params: {
  idHash: string;
  userId: number;
  expiresAt: number;
  now?: number;
}): Promise<void> {
  const now = params.now ?? Date.now();
  await client.execute({
    sql: `INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [params.idHash, params.userId, now, now, params.expiresAt],
  });
}

export async function findValidSessionWithUser(
  idHash: string,
  now = Date.now()
): Promise<{ idHash: string; expiresAt: number; lastSeenAt: number; user: DbUser } | undefined> {
  const result = await client.execute({
    sql: `SELECT
            s.id_hash AS session_id_hash,
            s.last_seen_at AS session_last_seen_at,
            s.expires_at AS session_expires_at,
            u.id, u.username, u.username_lower, u.password_hash, u.avatar,
            u.credits, u.career_xp, u.total_distance_km, u.total_takedowns,
            u.total_near_misses, u.total_bosses, u.total_runs, u.best_score,
            u.garage_json, u.created_at
          FROM sessions s
          INNER JOIN users u ON u.id = s.user_id
          WHERE s.id_hash = ? AND s.expires_at > ?`,
    args: [idHash, now],
  });
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    idHash: String(row.session_id_hash),
    lastSeenAt: Number(row.session_last_seen_at),
    expiresAt: Number(row.session_expires_at),
    user: mapUserRow(row),
  };
}

export async function touchSessionRecord(
  idHash: string,
  lastSeenAt: number,
  expiresAt: number
): Promise<void> {
  await client.execute({
    sql: 'UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?',
    args: [lastSeenAt, expiresAt, idHash],
  });
}

export async function deleteSessionByHash(idHash: string): Promise<void> {
  await client.execute({
    sql: 'DELETE FROM sessions WHERE id_hash = ?',
    args: [idHash],
  });
}

export async function deleteUserSessions(userId: number, exceptIdHash?: string): Promise<void> {
  if (exceptIdHash) {
    await client.execute({
      sql: 'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?',
      args: [userId, exceptIdHash],
    });
  } else {
    await client.execute({
      sql: 'DELETE FROM sessions WHERE user_id = ?',
      args: [userId],
    });
  }
}

export async function pruneExpiredSessions(now = Date.now()): Promise<void> {
  await client.execute({
    sql: 'DELETE FROM sessions WHERE expires_at <= ?',
    args: [now],
  });
}

export async function createUser(
  username: string,
  usernameLower: string,
  passwordHash: string,
  avatar: string | null = null,
  initialGarage?: CloudGarageState
): Promise<DbUser> {
  const now = Date.now();
  const cleanGarage = initialGarage
    ? sanitizeGarageState({ selectedCar: initialGarage.selectedCar, customizations: initialGarage.customizations })
    : sanitizeGarageState({});
  const result = await client.execute({
    sql: `INSERT INTO users (
      username, username_lower, password_hash, avatar,
      credits, career_xp, total_distance_km, total_takedowns,
      total_near_misses, total_bosses, total_runs, best_score,
      garage_json, created_at
    ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?)`,
    args: [username, usernameLower, passwordHash, avatar, JSON.stringify(cleanGarage), now],
  });
  return {
    id: Number(result.lastInsertRowid),
    username,
    username_lower: usernameLower,
    password_hash: passwordHash,
    avatar,
    credits: 0,
    career_xp: 0,
    total_distance_km: 0,
    total_takedowns: 0,
    total_near_misses: 0,
    total_bosses: 0,
    total_runs: 0,
    best_score: 0,
    garage_json: JSON.stringify(cleanGarage),
    created_at: now,
  };
}

export async function updateUserProfile(params: {
  userId: number;
  username: string;
  usernameLower: string;
  avatar: string | null;
  passwordHash?: string;
}): Promise<DbUser | undefined> {
  if (params.passwordHash) {
    await client.execute({
      sql: 'UPDATE users SET username = ?, username_lower = ?, avatar = ?, password_hash = ? WHERE id = ?',
      args: [params.username, params.usernameLower, params.avatar, params.passwordHash, params.userId],
    });
  } else {
    await client.execute({
      sql: 'UPDATE users SET username = ?, username_lower = ?, avatar = ? WHERE id = ?',
      args: [params.username, params.usernameLower, params.avatar, params.userId],
    });
  }

  await client.execute({
    sql: 'UPDATE scores SET username = ? WHERE user_id = ?',
    args: [params.username, params.userId],
  });

  invalidateLeaderboardCache();
  return findUserById(params.userId);
}

export async function getUserMissions(userId: number, now = new Date()): Promise<MissionProgressView[]> {
  const dailyKey = getDailyPeriodKey(now);
  const weeklyKey = getWeeklyPeriodKey(now);

  const result = await client.execute({
    sql: 'SELECT mission_id, period_key, progress, completed FROM user_missions WHERE user_id = ? AND period_key IN (?, ?)',
    args: [userId, dailyKey, weeklyKey],
  });

  const rowMap = new Map<string, { progress: number; completed: boolean }>();
  for (const r of result.rows) {
    rowMap.set(`${String(r.mission_id)}:${String(r.period_key)}`, {
      progress: Number(r.progress ?? 0),
      completed: Number(r.completed ?? 0) === 1,
    });
  }

  return MISSION_CATALOG.map((def) => {
    const periodKey = def.cadence === 'daily' ? dailyKey : weeklyKey;
    const saved = rowMap.get(`${def.id}:${periodKey}`);
    const progress = saved ? Math.min(def.target, saved.progress) : 0;
    const completed = saved ? saved.completed || progress >= def.target : false;
    return {
      ...def,
      progress: def.metric === 'distanceKm' ? Number(progress.toFixed(2)) : Math.floor(progress),
      completed,
      periodKey,
    };
  });
}

export async function getUserModeBestScores(userId: number): Promise<ModeBestScores> {
  const res = await client.execute({
    sql: `SELECT game_mode, MAX(score) AS best
          FROM scores
          WHERE user_id = ? AND mode = 'solo'
          GROUP BY game_mode`,
    args: [userId],
  });
  const best: ModeBestScores = { ...EMPTY_MODE_BEST_SCORES };
  for (const row of res.rows) {
    const gm = String(row.game_mode ?? '');
    const score = Math.max(0, Math.floor(Number(row.best ?? 0)));
    if (gm === 'classic' || gm === 'blitz' || gm === 'endless' || gm === 'hardcore') {
      best[gm] = Math.max(best[gm], score);
    }
  }
  return best;
}

export async function getUserScoredCarIds(userId: number): Promise<string[]> {
  const res = await client.execute({
    sql: 'SELECT DISTINCT car_spec FROM scores WHERE user_id = ?',
    args: [userId],
  });
  const out: string[] = [];
  for (const row of res.rows) {
    const carId = String(row.car_spec ?? '');
    if (VALID_CAR_IDS.has(carId)) out.push(carId);
  }
  return out;
}

function mergeUnlockedCars(garage: CloudGarageState, extraCarIds: string[]): string[] {
  const set = new Set<string>(STARTER_CAR_IDS);
  for (const id of garage.unlockedCars) {
    if (VALID_CAR_IDS.has(id)) set.add(id);
  }
  if (VALID_CAR_IDS.has(garage.selectedCar)) set.add(garage.selectedCar);
  for (const id of Object.keys(garage.customizations)) {
    if (VALID_CAR_IDS.has(id)) set.add(id);
  }
  for (const id of Object.keys(garage.upgrades)) {
    if (VALID_CAR_IDS.has(id)) set.add(id);
  }
  for (const id of extraCarIds) {
    if (VALID_CAR_IDS.has(id)) set.add(id);
  }
  return Array.from(set);
}

export async function getFullUserPayload(user: DbUser) {
  const stats = extractDriverStats(user);
  const rawGarage = extractCloudGarage(user);
  const [missions, modeBestScores, scoredCarIds] = await Promise.all([
    getUserMissions(user.id),
    getUserModeBestScores(user.id),
    getUserScoredCarIds(user.id),
  ]);
  const unlockedCars = mergeUnlockedCars(rawGarage, scoredCarIds);
  const garage: CloudGarageState = { ...rawGarage, unlockedCars };
  const isGrandmaster = isGrandmasterEligible({
    unlockedCount: unlockedCars.length,
    totalCars: CAR_SPECS.length,
    modeBestScores,
  });
  return {
    id: user.id,
    username: user.username,
    avatar: user.avatar,
    credits: stats.credits,
    careerXp: stats.careerXp,
    stats,
    garage,
    missions,
    modeBestScores,
    isGrandmaster,
  };
}

export async function saveUserGarageCosmetics(
  userId: number,
  selectedCar: CarSpecId,
  customizations: Record<string, CarCustomization>
): Promise<CloudGarageState | null> {
  const user = await findUserById(userId);
  if (!user) return null;

  const existing = extractCloudGarage(user);
  const scoredCarIds = await getUserScoredCarIds(userId);
  const effectiveUnlocked = mergeUnlockedCars(existing, scoredCarIds);
  const unlockedSet = new Set(effectiveUnlocked);

  // Never allow client sync to overwrite upgrades or unlock locked cars
  const nextSelectedCar = unlockedSet.has(selectedCar) ? selectedCar : existing.selectedCar;
  const filteredCustomizations: Record<string, CarCustomization> = { ...existing.customizations };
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
  // Skip Turso write if normalized garage JSON is unchanged
  if (user.garage_json === cleanJson) {
    return clean;
  }

  await client.execute({
    sql: 'UPDATE users SET garage_json = ? WHERE id = ?',
    args: [cleanJson, userId],
  });
  return clean;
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

  const tx = await client.transaction('write');
  try {
    const res = await tx.execute({
      sql: 'SELECT credits, garage_json FROM users WHERE id = ?',
      args: [userId],
    });
    const row = res.rows[0];
    if (!row) {
      await tx.rollback();
      return { ok: false, status: 404, error: 'Account not found.' };
    }

    const scoredRes = await tx.execute({
      sql: 'SELECT DISTINCT car_spec FROM scores WHERE user_id = ?',
      args: [userId],
    });
    const scoredCarIds = scoredRes.rows
      .map((r) => String(r.car_spec ?? ''))
      .filter((id) => VALID_CAR_IDS.has(id));

    const currentCredits = Math.max(0, Math.floor(Number(row.credits ?? 0)));
    const garage = row.garage_json
      ? sanitizeGarageState(JSON.parse(String(row.garage_json)))
      : sanitizeGarageState({});

    const effectiveUnlocked = mergeUnlockedCars(garage, scoredCarIds);
    const unlockedSet = new Set(effectiveUnlocked);

    const bestRes = await tx.execute({
      sql: `SELECT game_mode, MAX(score) AS best
            FROM scores
            WHERE user_id = ? AND mode = 'solo'
            GROUP BY game_mode`,
      args: [userId],
    });
    const modeBestScores: ModeBestScores = { ...EMPTY_MODE_BEST_SCORES };
    for (const r of bestRes.rows) {
      const gm = String(r.game_mode ?? '');
      const sc = Math.max(0, Math.floor(Number(r.best ?? 0)));
      if (gm === 'classic' || gm === 'blitz' || gm === 'endless' || gm === 'hardcore') {
        modeBestScores[gm] = Math.max(modeBestScores[gm], sc);
      }
    }

    if (unlockedSet.has(carSpec)) {
      const syncedGarage: CloudGarageState = { ...garage, unlockedCars: effectiveUnlocked };
      await tx.rollback();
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
      await tx.rollback();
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

    await tx.execute({
      sql: 'UPDATE users SET credits = ?, garage_json = ? WHERE id = ?',
      args: [nextCredits, JSON.stringify(nextGarage), userId],
    });

    await tx.commit();
    const isGrandmaster = isGrandmasterEligible({
      unlockedCount: nextUnlocked.length,
      totalCars: CAR_SPECS.length,
      modeBestScores,
    });
    if (isGrandmaster) invalidateLeaderboardCache();
    return {
      ok: true,
      credits: nextCredits,
      garage: nextGarage,
      modeBestScores,
      isGrandmaster,
    };
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      // ignore rollback error
    }
    throw err;
  }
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

  const tx = await client.transaction('write');
  try {
    const res = await tx.execute({
      sql: 'SELECT credits, garage_json FROM users WHERE id = ?',
      args: [userId],
    });
    const row = res.rows[0];
    if (!row) {
      await tx.rollback();
      return { ok: false, status: 404, error: 'Account not found.' };
    }

    const scoredRes = await tx.execute({
      sql: 'SELECT DISTINCT car_spec FROM scores WHERE user_id = ?',
      args: [userId],
    });
    const scoredCarIds = scoredRes.rows
      .map((r) => String(r.car_spec ?? ''))
      .filter((id) => VALID_CAR_IDS.has(id));

    const currentCredits = Math.max(0, Math.floor(Number(row.credits ?? 0)));
    const garage = row.garage_json
      ? sanitizeGarageState(JSON.parse(String(row.garage_json)))
      : sanitizeGarageState({});
    const effectiveUnlocked = mergeUnlockedCars(garage, scoredCarIds);
    if (!effectiveUnlocked.includes(carSpec)) {
      await tx.rollback();
      return { ok: false, status: 400, error: 'Unlock this vehicle before upgrading it.' };
    }
    garage.unlockedCars = effectiveUnlocked;

    const carUp = sanitizeUpgrades(garage.upgrades[carSpec]);
    const currentStage = carUp[upgradeKey];
    const cost = getNextUpgradeCost(currentStage);

    if (cost === null) {
      await tx.rollback();
      return { ok: false, status: 400, error: 'That component is already at Stage 3 max.' };
    }
    if (currentCredits < cost) {
      await tx.rollback();
      return { ok: false, status: 400, error: `Need ${cost.toLocaleString()} CR to install this stage.` };
    }

    const nextCredits = currentCredits - cost;
    carUp[upgradeKey] = currentStage + 1;
    garage.upgrades[carSpec] = carUp;

    await tx.execute({
      sql: 'UPDATE users SET credits = ?, garage_json = ? WHERE id = ?',
      args: [nextCredits, JSON.stringify(garage), userId],
    });

    await tx.commit();
    return { ok: true, credits: nextCredits, garage };
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export async function settleUserRun(params: {
  userId: number;
  runKey: string;
  score: number;
  distanceKm: number;
  nearMisses: number;
  takedowns: number;
  bossesDefeated: number;
  isMultiplayer: boolean;
}): Promise<RunSettlementResult | null> {
  const now = new Date();
  const dailyKey = getDailyPeriodKey(now);
  const weeklyKey = getWeeklyPeriodKey(now);

  const tx = await client.transaction('write');
  try {
    // Check idempotency key so a single run cannot be settled twice
    const cleanKey = params.runKey.trim().slice(0, 80);
    if (cleanKey) {
      const existingSettle = await tx.execute({
        sql: 'SELECT run_key FROM settled_runs WHERE run_key = ?',
        args: [cleanKey],
      });
      if (existingSettle.rows.length > 0) {
        await tx.rollback();
        const user = await findUserById(params.userId);
        if (!user) return null;
        return {
          raceCredits: 0,
          missionCredits: 0,
          totalCreditsEarned: 0,
          xpEarned: 0,
          completedMissions: [],
          stats: extractDriverStats(user),
          missions: await getUserMissions(params.userId, now),
        };
      }
      await tx.execute({
        sql: 'INSERT INTO settled_runs (run_key, user_id, created_at) VALUES (?, ?, ?)',
        args: [cleanKey, params.userId, Date.now()],
      });
    }

    const userRes = await tx.execute({
      sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`,
      args: [params.userId],
    });
    const userRow = userRes.rows[0];
    if (!userRow) {
      await tx.rollback();
      return null;
    }

    const dbUser = mapUserRow(userRow);
    const { raceCredits, xpEarned } = computeRunRewards({
      score: params.score,
      distanceKm: params.distanceKm,
      nearMisses: params.nearMisses,
      takedowns: params.takedowns,
      bossesDefeated: params.bossesDefeated,
      isMultiplayer: params.isMultiplayer,
    });

    // Update missions & compute mission bonus credits
    const missionRes = await tx.execute({
      sql: 'SELECT mission_id, period_key, progress, completed, reward_claimed FROM user_missions WHERE user_id = ? AND period_key IN (?, ?)',
      args: [params.userId, dailyKey, weeklyKey],
    });
    const missionRows = new Map<
      string,
      { progress: number; completed: boolean; rewardClaimed: boolean }
    >();
    for (const r of missionRes.rows) {
      missionRows.set(`${String(r.mission_id)}:${String(r.period_key)}`, {
        progress: Number(r.progress ?? 0),
        completed: Number(r.completed ?? 0) === 1,
        rewardClaimed: Number(r.reward_claimed ?? 0) === 1,
      });
    }

    let missionCredits = 0;
    const completedMissions: string[] = [];
    const missionsView: MissionProgressView[] = [];

    for (const def of MISSION_CATALOG) {
      const periodKey = def.cadence === 'daily' ? dailyKey : weeklyKey;
      const existing = missionRows.get(`${def.id}:${periodKey}`);
      const prev = existing ?? {
        progress: 0,
        completed: false,
        rewardClaimed: false,
      };

      let delta = 0;
      if (def.metric === 'nearMisses') delta = params.nearMisses;
      else if (def.metric === 'distanceKm') delta = params.distanceKm;
      else if (def.metric === 'takedowns') delta = params.takedowns;
      else if (def.metric === 'bosses') delta = params.bossesDefeated;
      else if (def.metric === 'runs') delta = 1;

      const nextProgress = Math.min(def.target, prev.progress + Math.max(0, delta));
      const nowCompleted = prev.completed || nextProgress >= def.target;
      let rewardClaimed = prev.rewardClaimed;

      if (nowCompleted && !rewardClaimed) {
        rewardClaimed = true;
        missionCredits += def.rewardCredits;
        completedMissions.push(def.id);
      }

      // Skip Turso write when mission state did not change (saves up to 6 writes per run)
      const changed =
        !existing ||
        nextProgress !== prev.progress ||
        nowCompleted !== prev.completed ||
        rewardClaimed !== prev.rewardClaimed;

      if (changed) {
        await tx.execute({
          sql: `INSERT INTO user_missions (user_id, mission_id, period_key, progress, completed, reward_claimed)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id, mission_id, period_key)
                DO UPDATE SET progress = excluded.progress, completed = excluded.completed, reward_claimed = excluded.reward_claimed`,
          args: [
            params.userId,
            def.id,
            periodKey,
            nextProgress,
            nowCompleted ? 1 : 0,
            rewardClaimed ? 1 : 0,
          ],
        });
      }

      missionsView.push({
        ...def,
        progress: def.metric === 'distanceKm' ? Number(nextProgress.toFixed(2)) : Math.floor(nextProgress),
        completed: nowCompleted,
        periodKey,
      });
    }

    const totalCreditsEarned = raceCredits + missionCredits;
    const nextCredits = dbUser.credits + totalCreditsEarned;
    const nextXp = dbUser.career_xp + xpEarned;
    const nextDist = Number((dbUser.total_distance_km + params.distanceKm).toFixed(2));
    const nextTakedowns = dbUser.total_takedowns + params.takedowns;
    const nextNearMisses = dbUser.total_near_misses + params.nearMisses;
    const nextBosses = dbUser.total_bosses + params.bossesDefeated;
    const nextRuns = dbUser.total_runs + 1;
    const nextBest = Math.max(dbUser.best_score, Math.floor(params.score));

    await tx.execute({
      sql: `UPDATE users
            SET credits = ?, career_xp = ?, total_distance_km = ?, total_takedowns = ?,
                total_near_misses = ?, total_bosses = ?, total_runs = ?, best_score = ?
            WHERE id = ?`,
      args: [
        nextCredits,
        nextXp,
        nextDist,
        nextTakedowns,
        nextNearMisses,
        nextBosses,
        nextRuns,
        nextBest,
        params.userId,
      ],
    });

    await tx.commit();

    const updatedStats: DriverStats = {
      credits: nextCredits,
      careerXp: nextXp,
      totalDistanceKm: nextDist,
      totalTakedowns: nextTakedowns,
      totalNearMisses: nextNearMisses,
      totalBosses: nextBosses,
      totalRuns: nextRuns,
      bestScore: nextBest,
    };

    return {
      raceCredits,
      missionCredits,
      totalCreditsEarned,
      xpEarned,
      completedMissions,
      stats: updatedStats,
      missions: missionsView,
    };
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      // ignore rollback error
    }
    throw err;
  }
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
  // Fast indexed read first: skip write transaction completely if this doesn't beat the player's car/mode best
  const preCheck = await client.execute({
    sql: `SELECT id, score
          FROM scores
          WHERE user_id = ? AND mode = ? AND game_mode = ? AND car_spec = ?
          LIMIT 1`,
    args: [params.userId, params.mode, params.gameMode, params.carSpec],
  });
  const preRow = preCheck.rows[0];
  if (preRow && params.score <= Number(preRow.score)) {
    return { id: Number(preRow.id), updated: false };
  }

  let ghostJson: string | null = null;
  if (params.mode === 'solo' && params.ghostSamples && params.ghostSamples.length >= 4) {
    const cleanSamples = sanitizeGhostSamples(params.ghostSamples);
    if (cleanSamples.length >= 4) {
      const cleanCustom = sanitizeCustomization(
        params.ghostCustomization,
        getCarSpec(params.carSpec).defaultCustomization
      );
      ghostJson = JSON.stringify({
        customization: cleanCustom,
        samples: cleanSamples,
      });
    }
  }

  const now = Date.now();
  const tx = await client.transaction('write');
  try {
    const existingRes = await tx.execute({
      sql: `SELECT id, score
            FROM scores
            WHERE user_id = ? AND mode = ? AND game_mode = ? AND car_spec = ?
            LIMIT 1`,
      args: [params.userId, params.mode, params.gameMode, params.carSpec],
    });

    let rowId: number;
    let updated = false;

    if (existingRes.rows.length === 0) {
      const result = await tx.execute({
        sql: `INSERT INTO scores (
          user_id, username, car_spec, score, distance_km, sector,
          peak_speed_kmh, near_misses, takedowns, mode, game_mode, ghost_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          ghostJson,
          now,
        ],
      });
      rowId = Number(result.lastInsertRowid);
      updated = true;
    } else {
      const bestRow = existingRes.rows[0];
      rowId = Number(bestRow.id);
      const existingScore = Number(bestRow.score);

      if (params.score > existingScore) {
        await tx.execute({
          sql: `UPDATE scores
                SET username = ?, car_spec = ?, score = ?, distance_km = ?, sector = ?,
                    peak_speed_kmh = ?, near_misses = ?, takedowns = ?, ghost_json = ?, created_at = ?
                WHERE id = ?`,
          args: [
            params.username,
            params.carSpec,
            params.score,
            params.distanceKm,
            params.sector,
            params.peakSpeedKmh,
            params.nearMisses,
            params.takedowns,
            ghostJson,
            now,
            rowId,
          ],
        });
        updated = true;
      }
    }

    if (updated) {
      await tx.execute({
        sql: 'UPDATE users SET best_score = ? WHERE id = ? AND best_score < ?',
        args: [params.score, params.userId, params.score],
      });
    }

    await tx.commit();
    if (updated) {
      invalidateLeaderboardCache();
      if (ghostJson) {
        invalidateGhostCache(params.gameMode, params.carSpec);
      }
    }
    return { id: rowId, updated };
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      // ignore rollback error
    }
    throw err;
  }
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
  const cacheKey = `${carFilter}:${modeFilter}`;
  const now = Date.now();
  const cached = leaderboardCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    const myEntry =
      currentUserId !== null
        ? cached.entries.find((e) => e.userId === currentUserId) ?? null
        : null;
    return {
      entries: cached.entries.slice(0, limit),
      myEntry,
      totalPlayers: cached.totalPlayers,
    };
  }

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

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Single query returning each player's highest score inside the selected category/mode
  const baseQuery = `
    WITH ranked AS (
      SELECT
        user_id, username, car_spec, score, distance_km, sector,
        peak_speed_kmh, near_misses, takedowns, mode, game_mode, created_at,
        ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY score DESC, id DESC) AS rn
      FROM scores
      ${whereClause}
    )
    SELECT r.user_id, r.username, u.avatar AS avatar, COALESCE(u.career_xp, 0) AS career_xp,
           u.garage_json AS garage_json,
           r.car_spec, r.score, r.distance_km, r.sector,
           r.peak_speed_kmh, r.near_misses, r.takedowns, r.mode, r.game_mode, r.created_at
    FROM ranked r
    LEFT JOIN users u ON u.id = r.user_id
    WHERE r.rn = 1
    ORDER BY r.score DESC, r.created_at DESC
  `;

  const result = await client.execute({ sql: baseQuery, args });

  // Only resolve Grandmaster eligibility for top displayed rows (+ current user if outside top N)
  const checkRows = result.rows.slice(0, limit);
  if (currentUserId !== null) {
    const meRow = result.rows.find((r) => Number(r.user_id) === currentUserId);
    if (meRow && !checkRows.includes(meRow)) {
      checkRows.push(meRow);
    }
  }

  const uids: number[] = [];
  const garageJsonByUser = new Map<number, string | null>();
  for (const row of checkRows) {
    const uid = Number(row.user_id);
    if (Number.isFinite(uid) && !garageJsonByUser.has(uid)) {
      uids.push(uid);
      garageJsonByUser.set(
        uid,
        row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null
      );
    }
  }

  const grandmasterByUser = new Map<number, boolean>();
  if (uids.length > 0) {
    const placeholders = uids.map(() => '?').join(', ');
    const [bestRes, scoredRes] = await Promise.all([
      client.execute({
        sql: `SELECT user_id, game_mode, MAX(score) AS best
              FROM scores
              WHERE mode = 'solo' AND user_id IN (${placeholders})
              GROUP BY user_id, game_mode`,
        args: uids,
      }),
      client.execute({
        sql: `SELECT DISTINCT user_id, car_spec
              FROM scores
              WHERE user_id IN (${placeholders})`,
        args: uids,
      }),
    ]);

    const bestByUser = new Map<number, ModeBestScores>();
    for (const r of bestRes.rows) {
      const uid = Number(r.user_id);
      const gm = String(r.game_mode ?? '');
      const sc = Math.max(0, Math.floor(Number(r.best ?? 0)));
      const entry = bestByUser.get(uid) ?? { ...EMPTY_MODE_BEST_SCORES };
      if (gm === 'classic' || gm === 'blitz' || gm === 'endless' || gm === 'hardcore') {
        entry[gm] = Math.max(entry[gm], sc);
      }
      bestByUser.set(uid, entry);
    }

    const scoredCarsByUser = new Map<number, string[]>();
    for (const r of scoredRes.rows) {
      const uid = Number(r.user_id);
      const carId = String(r.car_spec ?? '');
      if (!VALID_CAR_IDS.has(carId)) continue;
      const list = scoredCarsByUser.get(uid);
      if (list) list.push(carId);
      else scoredCarsByUser.set(uid, [carId]);
    }

    for (const uid of uids) {
      const rawJson = garageJsonByUser.get(uid);
      let garage: CloudGarageState;
      try {
        garage = rawJson ? sanitizeGarageState(JSON.parse(rawJson)) : sanitizeGarageState({});
      } catch {
        garage = sanitizeGarageState({});
      }
      const unlocked = mergeUnlockedCars(garage, scoredCarsByUser.get(uid) ?? []);
      grandmasterByUser.set(
        uid,
        isGrandmasterEligible({
          unlockedCount: unlocked.length,
          totalCars: CAR_SPECS.length,
          modeBestScores: bestByUser.get(uid),
        })
      );
    }
  }

  const allEntries: LeaderboardEntry[] = result.rows.map((row, idx) => {
    const gm = String(row.game_mode ?? 'classic');
    const uid = Number(row.user_id);
    return {
      rank: idx + 1,
      userId: uid,
      username: String(row.username),
      avatar: row.avatar !== null && row.avatar !== undefined ? String(row.avatar) : null,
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
      isGrandmaster: Boolean(grandmasterByUser.get(uid)),
      createdAt: Number(row.created_at),
    };
  });

  setBoundedCache(leaderboardCache, cacheKey, {
    expiresAt: now + LEADERBOARD_CACHE_TTL_MS,
    entries: allEntries,
    totalPlayers: allEntries.length,
  });

  const myEntry =
    currentUserId !== null ? allEntries.find((e) => e.userId === currentUserId) ?? null : null;

  return {
    entries: allEntries.slice(0, limit),
    myEntry,
    totalPlayers: allEntries.length,
  };
}

export async function getTopGhostReplay(
  gameMode: SoloGameMode,
  carSpec?: string
): Promise<GhostReplay | null> {
  const cacheKey = `${gameMode}:${carSpec && VALID_CAR_IDS.has(carSpec) ? carSpec : '__any__'}`;
  const now = Date.now();
  const cached = ghostCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.ghost;
  }

  const tryQuery = async (filterByCar: boolean): Promise<GhostReplay | null> => {
    const sql = filterByCar
      ? `SELECT username, car_spec, score, game_mode, ghost_json
         FROM scores
         WHERE mode = 'solo' AND game_mode = ? AND car_spec = ? AND ghost_json IS NOT NULL
         ORDER BY score DESC, id DESC
         LIMIT 1`
      : `SELECT username, car_spec, score, game_mode, ghost_json
         FROM scores
         WHERE mode = 'solo' AND game_mode = ? AND ghost_json IS NOT NULL
         ORDER BY score DESC, id DESC
         LIMIT 1`;
    const args: InValue[] = filterByCar && carSpec ? [gameMode, carSpec] : [gameMode];
    const res = await client.execute({ sql, args });
    const row = res.rows[0];
    if (!row || !row.ghost_json) return null;

    try {
      const parsed = JSON.parse(String(row.ghost_json)) as {
        customization?: Partial<CarCustomization>;
        samples?: unknown;
      };
      const samples = sanitizeGhostSamples(parsed.samples);
      if (samples.length < 4) return null;
      const specId = String(row.car_spec);
      return {
        username: String(row.username),
        carSpec: VALID_CAR_IDS.has(specId) ? specId : 'apex',
        customization: sanitizeCustomization(
          parsed.customization,
          getCarSpec(specId).defaultCustomization
        ),
        score: Number(row.score),
        gameMode,
        samples,
      };
    } catch {
      return null;
    }
  };

  let ghost: GhostReplay | null = null;
  if (carSpec && VALID_CAR_IDS.has(carSpec)) {
    ghost = await tryQuery(true);
  }
  if (!ghost) {
    ghost = await tryQuery(false);
  }
  setBoundedCache(ghostCache, cacheKey, {
    expiresAt: now + GHOST_CACHE_TTL_MS,
    ghost,
  });
  return ghost;
}
