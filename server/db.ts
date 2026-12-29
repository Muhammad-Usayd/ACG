import { createClient, type Client, type InStatement, type InValue, type Row } from '@libsql/client';
import crypto from 'crypto';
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
import type { UserSettings } from '../src/game/types.ts';

const SCHEMA_VERSION = 4;
const OPTIMISTIC_WRITE_MAX_RETRIES = 3;
const SETTLE_WRITE_MAX_RETRIES = 5;
const PRUNE_BATCH_LIMIT = 250;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

const VALID_MISSION_IDS = new Set<string>(MISSION_CATALOG.map((m) => m.id));
const VALID_PERIOD_KEY_RE = /^\d{4}-(?:\d{2}-\d{2}|W\d{2})$/;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  soloMode: 'classic',
  isMuted: false,
  autoAccelerate: false,
  tiltEnabled: false,
  hapticsEnabled: true,
  ghostEnabled: false,
};

export function sanitizeUserSettings(raw: Partial<UserSettings> | null | undefined): UserSettings {
  const mode = raw?.soloMode;
  return {
    soloMode: mode && VALID_GAME_MODES.has(mode) ? mode : 'classic',
    isMuted: Boolean(raw?.isMuted),
    autoAccelerate: Boolean(raw?.autoAccelerate),
    tiltEnabled: Boolean(raw?.tiltEnabled),
    hapticsEnabled: raw?.hapticsEnabled === undefined ? true : Boolean(raw.hapticsEnabled),
    ghostEnabled: Boolean(raw?.ghostEnabled),
  };
}

export interface DbUser {
  id: number;
  username: string;
  username_lower: string;
  password_hash: string;
  credits: number;
  career_xp: number;
  total_distance_km: number;
  total_takedowns: number;
  total_near_misses: number;
  total_bosses: number;
  total_runs: number;
  best_score: number;
  garage_json: string | null;
  missions_json: string | null;
  mode_bests_json: string | null;
  is_grandmaster: number;
  token_version: number;
  is_founder: number;
  created_at: number;
}

export interface StoredMissionEntry {
  p: number; // progress
  c: 0 | 1; // completed
  r: 0 | 1; // reward claimed
}

export type StoredMissionsMap = Record<string, StoredMissionEntry>;

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  username: string;
  avatar: string | null;
  isFounder: boolean;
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

export interface UserAvatarRecord {
  avatar: string | null;
  updatedAt: number;
  etag: string;
}

export type ConsumeRunNonceResult =
  | { ok: true }
  | { ok: false; reason: 'duplicate' | 'payload_mismatch' };

// Compact on-disk ghost format: { c: customization, s: [t, d, x, n?][] }
type CompactGhostSample = [number, number, number] | [number, number, number, 1];
interface CompactGhostPayload {
  c: CarCustomization;
  s: CompactGhostSample[];
}

// In-memory LRU caches to keep Turso reads and memory bounded
const LEADERBOARD_CACHE_TTL_MS = 60_000;
const GHOST_CACHE_TTL_MS = 120_000;
const AVATAR_CACHE_TTL_MS = 5 * 60_000;
const MISSING_AVATAR_CACHE_TTL_MS = 60_000;
const LEADERBOARD_CACHE_DISPLAY_LIMIT = 50;
const MAX_CACHE_ENTRIES = 200;
const MAX_AVATAR_CACHE_ENTRIES = 240;
const MAX_AVATAR_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_MISSING_AVATAR_CACHE_ENTRIES = 500;

interface CachedLeaderboard {
  expiresAt: number;
  carFilter: string;
  modeFilter: string;
  entries: Omit<LeaderboardEntry, 'avatar'>[];
  totalPlayers: number;
}

interface CachedGhost {
  expiresAt: number;
  ghost: GhostReplay | null;
  score: number;
}

interface CachedAvatar {
  expiresAt: number;
  record: UserAvatarRecord;
  byteSize: number;
}

const leaderboardCache = new Map<string, CachedLeaderboard>();
const ghostCache = new Map<string, CachedGhost>();
const avatarCache = new Map<number, CachedAvatar>();
const missingAvatarCache = new Map<number, number>(); // userId -> expiresAt
let avatarCacheBytes = 0;

let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
let maintenanceRunning = false;

function getBoundedCache<T>(map: Map<string, T>, key: string): T | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(key);
  map.set(key, value);
}

function makeAvatarEtag(avatar: string | null, updatedAt: number): string {
  const hash = crypto
    .createHash('sha1')
    .update(avatar ?? '')
    .update(':')
    .update(String(updatedAt))
    .digest('hex')
    .slice(0, 16);
  return `"av-${hash}"`;
}

export function formatPublicAvatar(
  userId: number,
  avatar: string | null,
  etag: string
): string | null {
  if (!avatar) return null;
  if (avatar.startsWith('preset:')) return avatar;
  const version = etag.replace(/[^a-zA-Z0-9_-]/g, '');
  return `/api/avatars/${userId}?v=${version}`;
}

function setMissingAvatarCache(userId: number, now = Date.now()): void {
  if (missingAvatarCache.size >= MAX_MISSING_AVATAR_CACHE_ENTRIES && !missingAvatarCache.has(userId)) {
    const oldest = missingAvatarCache.keys().next().value;
    if (oldest !== undefined) missingAvatarCache.delete(oldest);
  }
  missingAvatarCache.delete(userId);
  missingAvatarCache.set(userId, now + MISSING_AVATAR_CACHE_TTL_MS);
}

function setAvatarCache(userId: number, record: UserAvatarRecord): void {
  const prev = avatarCache.get(userId);
  if (prev) {
    avatarCacheBytes -= prev.byteSize;
    avatarCache.delete(userId);
  }
  if (!record.avatar) {
    setMissingAvatarCache(userId);
    return;
  }
  missingAvatarCache.delete(userId);

  const byteSize = Buffer.byteLength(record.avatar, 'utf8');
  while (
    avatarCache.size > 0 &&
    (avatarCache.size >= MAX_AVATAR_CACHE_ENTRIES || avatarCacheBytes + byteSize > MAX_AVATAR_CACHE_BYTES)
  ) {
    const oldestKey = avatarCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = avatarCache.get(oldestKey);
    if (evicted) avatarCacheBytes -= evicted.byteSize;
    avatarCache.delete(oldestKey);
  }
  avatarCache.set(userId, {
    expiresAt: Date.now() + AVATAR_CACHE_TTL_MS,
    record,
    byteSize,
  });
  avatarCacheBytes += byteSize;
}

export function invalidateAvatarCache(userId?: number): void {
  if (userId === undefined) {
    avatarCache.clear();
    missingAvatarCache.clear();
    avatarCacheBytes = 0;
    return;
  }
  missingAvatarCache.delete(userId);
  const prev = avatarCache.get(userId);
  if (prev) {
    avatarCacheBytes -= prev.byteSize;
    avatarCache.delete(userId);
  }
}

export function invalidateLeaderboardCache(): void {
  leaderboardCache.clear();
}

function invalidateLeaderboardCacheForScore(params: {
  mode: 'solo' | 'multiplayer';
  gameMode: SoloGameMode;
  carSpec: string;
  newScore: number;
  userId: number;
}): void {
  const carClassFilter = `class:${getCarSpec(params.carSpec).carClass}`;
  for (const [key, cached] of leaderboardCache.entries()) {
    const modeMatches =
      cached.modeFilter === 'all' ||
      (params.mode === 'multiplayer' && cached.modeFilter === 'multiplayer') ||
      (params.mode === 'solo' && cached.modeFilter === params.gameMode);
    if (!modeMatches) continue;

    const carMatches =
      cached.carFilter === 'all' ||
      cached.carFilter === params.carSpec ||
      cached.carFilter === carClassFilter;
    if (!carMatches) continue;

    const alreadyListed = cached.entries.some((e) => e.userId === params.userId);
    const belowCutoff =
      cached.entries.length >= LEADERBOARD_CACHE_DISPLAY_LIMIT &&
      params.newScore <= cached.entries[cached.entries.length - 1].score;
    if (!alreadyListed && belowCutoff) {
      cached.totalPlayers += 1;
      continue;
    }
    leaderboardCache.delete(key);
  }
}

function patchLeaderboardGrandmaster(userId: number, isGrandmaster: boolean): void {
  for (const cached of leaderboardCache.values()) {
    for (const entry of cached.entries) {
      if (entry.userId === userId) {
        entry.isGrandmaster = isGrandmaster;
      }
    }
  }
}

export function invalidateGhostCache(
  gameMode?: SoloGameMode,
  carSpec?: string,
  newScore?: number
): void {
  if (!gameMode) {
    ghostCache.clear();
    return;
  }
  const keysToCheck = [`${gameMode}:__any__`];
  if (carSpec) {
    keysToCheck.push(`${gameMode}:${carSpec}`);
  }
  for (const key of keysToCheck) {
    const cached = ghostCache.get(key);
    if (!cached) continue;
    if (newScore === undefined || newScore >= cached.score || !cached.ghost) {
      ghostCache.delete(key);
    }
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
  id, username, username_lower, password_hash,
  credits, career_xp, total_distance_km, total_takedowns,
  total_near_misses, total_bosses, total_runs, best_score,
  garage_json, missions_json, mode_bests_json, is_grandmaster,
  token_version, is_founder, created_at
`;

async function tableExists(name: string): Promise<boolean> {
  const res = await client.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    args: [name],
  });
  return res.rows.length > 0;
}

async function tryDropColumn(
  table: string,
  cols: Set<string>,
  col: string,
  fallbackNullSql: string
): Promise<void> {
  if (!cols.has(col.toLowerCase())) return;
  try {
    await client.execute(`ALTER TABLE ${table} DROP COLUMN ${col}`);
    cols.delete(col.toLowerCase());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such column/i.test(msg)) {
      cols.delete(col.toLowerCase());
      return;
    }
    console.warn(`Could not drop column ${table}.${col} (${msg}); clearing values instead.`);
    await client.execute(fallbackNullSql);
  }
}

function isAllowedMissionMapKey(key: string): boolean {
  const sepIdx = key.indexOf(':');
  if (sepIdx <= 0 || sepIdx === key.length - 1) return false;
  const missionId = key.slice(0, sepIdx);
  const periodKey = key.slice(sepIdx + 1);
  return VALID_MISSION_IDS.has(missionId) && VALID_PERIOD_KEY_RE.test(periodKey);
}

function parseMissionsJson(raw: string | null | undefined): StoredMissionsMap {
  const out = Object.create(null) as StoredMissionsMap;
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAllowedMissionMapKey(k)) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const entry = v as { p?: unknown; c?: unknown; r?: unknown };
      const progress = Number(entry.p);
      out[k] = {
        p: Number.isFinite(progress) && progress > 0 ? progress : 0,
        c: entry.c ? 1 : 0,
        r: entry.r ? 1 : 0,
      };
    }
    return out;
  } catch {
    return out;
  }
}

export function extractModeBestScores(raw: string | null | undefined): ModeBestScores {
  const out: ModeBestScores = { ...EMPTY_MODE_BEST_SCORES };
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Partial<ModeBestScores>;
    if (!parsed || typeof parsed !== 'object') return out;
    for (const mode of ['classic', 'blitz', 'endless', 'hardcore'] as const) {
      const val = Number(parsed[mode] ?? 0);
      if (Number.isFinite(val) && val > 0) {
        out[mode] = Math.floor(val);
      }
    }
  } catch {
    // ignore malformed JSON
  }
  return out;
}

function parseStoredGarage(raw: string | null | undefined): CloudGarageState {
  if (!raw) return sanitizeGarageState({});
  try {
    return sanitizeGarageState(JSON.parse(raw));
  } catch {
    return sanitizeGarageState({});
  }
}

// Only starter cars and purchased unlockedCars in garage_json.
function mergeUnlockedCars(garage: CloudGarageState): string[] {
  const set = new Set<string>(STARTER_CAR_IDS);
  for (const id of garage.unlockedCars) {
    if (VALID_CAR_IDS.has(id)) {
      set.add(id);
    }
  }
  return Array.from(set);
}

function mergeUpgradeMaps(
  base: Record<string, ReturnType<typeof sanitizeUpgrades>>,
  extra: Record<string, ReturnType<typeof sanitizeUpgrades>>
): Record<string, ReturnType<typeof sanitizeUpgrades>> {
  const out: Record<string, ReturnType<typeof sanitizeUpgrades>> = Object.create(null);
  for (const [carId, up] of Object.entries(base)) {
    if (VALID_CAR_IDS.has(carId)) {
      out[carId] = sanitizeUpgrades(up);
    }
  }
  for (const [carId, up] of Object.entries(extra)) {
    if (!VALID_CAR_IDS.has(carId)) continue;
    const prev = sanitizeUpgrades(out[carId]);
    out[carId] = {
      engine: Math.max(prev.engine, up.engine),
      nitro: Math.max(prev.nitro, up.nitro),
      tires: Math.max(prev.tires, up.tires),
      armor: Math.max(prev.armor, up.armor),
    };
  }
  return out;
}

function encodeGhostPayload(custom: CarCustomization, samples: GhostSample[]): string {
  const compact: CompactGhostPayload = {
    c: custom,
    s: samples.map((pt) => {
      const t = Number(pt.t.toFixed(2));
      const d = Number(pt.d.toFixed(4));
      const x = Number(pt.x.toFixed(3));
      return pt.n ? [t, d, x, 1] : [t, d, x];
    }),
  };
  return JSON.stringify(compact);
}

function parseGhostPayload(
  rawJson: string,
  carSpec: string
): { customization: CarCustomization; samples: GhostSample[] } | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;

    let rawCustom: Partial<CarCustomization> | undefined;
    let rawSamples: unknown;

    if (Array.isArray(parsed.s)) {
      rawCustom = parsed.c as Partial<CarCustomization> | undefined;
      rawSamples = (parsed.s as unknown[]).map((entry) => {
        if (!Array.isArray(entry) || entry.length < 3) return null;
        return {
          t: Number(entry[0]),
          d: Number(entry[1]),
          x: Number(entry[2]),
          n: entry[3] ? true : undefined,
        };
      });
    } else {
      rawCustom = parsed.customization as Partial<CarCustomization> | undefined;
      rawSamples = parsed.samples;
    }

    const samples = sanitizeGhostSamples(rawSamples);
    if (samples.length < 4) return null;
    const customization = sanitizeCustomization(
      rawCustom,
      getCarSpec(carSpec).defaultCustomization
    );
    return { customization, samples };
  } catch {
    return null;
  }
}

async function addColumnIfMissing(cols: Set<string>, col: string, sql: string): Promise<void> {
  if (cols.has(col.toLowerCase())) return;
  try {
    await client.execute(sql);
    cols.add(col.toLowerCase());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate column name/i.test(msg)) {
      cols.add(col.toLowerCase());
      return;
    }
    throw err;
  }
}

async function applyConfiguredFounderId(): Promise<void> {
  const raw = process.env.FOUNDER_USER_ID?.trim();
  if (!raw || !/^\d+$/.test(raw)) return;
  const founderUserId = Number(raw);
  if (!Number.isSafeInteger(founderUserId) || founderUserId <= 0) return;

  await client.execute({
    sql: 'UPDATE users SET is_founder = 1 WHERE id = ? AND is_founder = 0',
    args: [founderUserId],
  });
}

async function runSchemaInit(): Promise<void> {
  // Turso disallows write PRAGMAs (e.g. user_version), so track schema version here.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS active_solo_runs (
      user_id INTEGER PRIMARY KEY,
      nonce TEXT NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  let currentVersion = 0;
  const metaRes = await client.execute({
    sql: 'SELECT value FROM schema_meta WHERE key = ?',
    args: ['schema_version'],
  });
  if (metaRes.rows[0]?.value !== undefined) {
    currentVersion = Number(metaRes.rows[0].value) || 0;
  } else {
    try {
      const versionRes = await client.execute('PRAGMA user_version');
      currentVersion = Number(versionRes.rows[0]?.user_version ?? 0);
    } catch {
      currentVersion = 0;
    }
  }

  if (currentVersion >= SCHEMA_VERSION) {
    return;
  }

  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      username_lower TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      credits INTEGER NOT NULL DEFAULT 0,
      career_xp INTEGER NOT NULL DEFAULT 0,
      total_distance_km REAL NOT NULL DEFAULT 0,
      total_takedowns INTEGER NOT NULL DEFAULT 0,
      total_near_misses INTEGER NOT NULL DEFAULT 0,
      total_bosses INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0,
      best_score INTEGER NOT NULL DEFAULT 0,
      garage_json TEXT,
      missions_json TEXT,
      mode_bests_json TEXT,
      is_grandmaster INTEGER NOT NULL DEFAULT 0,
      token_version INTEGER NOT NULL DEFAULT 0,
      is_founder INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id INTEGER PRIMARY KEY,
      avatar TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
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
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS score_ghosts (
      score_id INTEGER PRIMARY KEY,
      ghost_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (score_id) REFERENCES scores(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS settled_runs (
      run_key TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      car_spec TEXT NOT NULL DEFAULT 'apex',
      mode TEXT NOT NULL DEFAULT 'solo',
      game_mode TEXT NOT NULL DEFAULT 'classic',
      score INTEGER NOT NULL DEFAULT 0,
      distance_km REAL NOT NULL DEFAULT 0,
      sector INTEGER NOT NULL DEFAULT 1,
      peak_speed_kmh INTEGER NOT NULL DEFAULT 0,
      near_misses INTEGER NOT NULL DEFAULT 0,
      takedowns INTEGER NOT NULL DEFAULT 0,
      bosses_defeated INTEGER NOT NULL DEFAULT 0,
      race_credits INTEGER NOT NULL DEFAULT 0,
      mission_credits INTEGER NOT NULL DEFAULT 0,
      xp_earned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER PRIMARY KEY,
      solo_mode TEXT NOT NULL DEFAULT 'classic',
      is_muted INTEGER NOT NULL DEFAULT 0,
      auto_accelerate INTEGER NOT NULL DEFAULT 0,
      tilt_enabled INTEGER NOT NULL DEFAULT 0,
      haptics_enabled INTEGER NOT NULL DEFAULT 1,
      ghost_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS multiplayer_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code TEXT NOT NULL,
      game_mode TEXT NOT NULL,
      track_seed INTEGER NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      standings_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS used_run_tokens (
      nonce TEXT NOT NULL,
      scope TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER NOT NULL,
      payload_hash TEXT,
      PRIMARY KEY (nonce, scope)
    );
  `);

  const usersInfo = await client.execute('PRAGMA table_info(users)');
  const userCols = new Set(usersInfo.rows.map((r) => String(r.name).toLowerCase()));
  const userMigrations: [string, string][] = [
    ['credits', 'ALTER TABLE users ADD COLUMN credits INTEGER NOT NULL DEFAULT 0'],
    ['career_xp', 'ALTER TABLE users ADD COLUMN career_xp INTEGER NOT NULL DEFAULT 0'],
    ['total_distance_km', 'ALTER TABLE users ADD COLUMN total_distance_km REAL NOT NULL DEFAULT 0'],
    ['total_takedowns', 'ALTER TABLE users ADD COLUMN total_takedowns INTEGER NOT NULL DEFAULT 0'],
    ['total_near_misses', 'ALTER TABLE users ADD COLUMN total_near_misses INTEGER NOT NULL DEFAULT 0'],
    ['total_bosses', 'ALTER TABLE users ADD COLUMN total_bosses INTEGER NOT NULL DEFAULT 0'],
    ['total_runs', 'ALTER TABLE users ADD COLUMN total_runs INTEGER NOT NULL DEFAULT 0'],
    ['best_score', 'ALTER TABLE users ADD COLUMN best_score INTEGER NOT NULL DEFAULT 0'],
    ['garage_json', 'ALTER TABLE users ADD COLUMN garage_json TEXT'],
    ['missions_json', 'ALTER TABLE users ADD COLUMN missions_json TEXT'],
    ['mode_bests_json', 'ALTER TABLE users ADD COLUMN mode_bests_json TEXT'],
    ['is_grandmaster', 'ALTER TABLE users ADD COLUMN is_grandmaster INTEGER NOT NULL DEFAULT 0'],
    ['token_version', 'ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0'],
    ['is_founder', 'ALTER TABLE users ADD COLUMN is_founder INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, sql] of userMigrations) {
    await addColumnIfMissing(userCols, col, sql);
  }

  const scoresInfo = await client.execute('PRAGMA table_info(scores)');
  const scoreCols = new Set(scoresInfo.rows.map((r) => String(r.name).toLowerCase()));
  await addColumnIfMissing(
    scoreCols,
    'game_mode',
    "ALTER TABLE scores ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'"
  );

  const settledInfo = await client.execute('PRAGMA table_info(settled_runs)');
  const settledCols = new Set(settledInfo.rows.map((r) => String(r.name).toLowerCase()));
  const settledMigrations: [string, string][] = [
    ['car_spec', "ALTER TABLE settled_runs ADD COLUMN car_spec TEXT NOT NULL DEFAULT 'apex'"],
    ['mode', "ALTER TABLE settled_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'solo'"],
    ['game_mode', "ALTER TABLE settled_runs ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'"],
    ['score', 'ALTER TABLE settled_runs ADD COLUMN score INTEGER NOT NULL DEFAULT 0'],
    ['distance_km', 'ALTER TABLE settled_runs ADD COLUMN distance_km REAL NOT NULL DEFAULT 0'],
    ['sector', 'ALTER TABLE settled_runs ADD COLUMN sector INTEGER NOT NULL DEFAULT 1'],
    ['peak_speed_kmh', 'ALTER TABLE settled_runs ADD COLUMN peak_speed_kmh INTEGER NOT NULL DEFAULT 0'],
    ['near_misses', 'ALTER TABLE settled_runs ADD COLUMN near_misses INTEGER NOT NULL DEFAULT 0'],
    ['takedowns', 'ALTER TABLE settled_runs ADD COLUMN takedowns INTEGER NOT NULL DEFAULT 0'],
    ['bosses_defeated', 'ALTER TABLE settled_runs ADD COLUMN bosses_defeated INTEGER NOT NULL DEFAULT 0'],
    ['race_credits', 'ALTER TABLE settled_runs ADD COLUMN race_credits INTEGER NOT NULL DEFAULT 0'],
    ['mission_credits', 'ALTER TABLE settled_runs ADD COLUMN mission_credits INTEGER NOT NULL DEFAULT 0'],
    ['xp_earned', 'ALTER TABLE settled_runs ADD COLUMN xp_earned INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, sql] of settledMigrations) {
    await addColumnIfMissing(settledCols, col, sql);
  }

  const usedTokensInfo = await client.execute('PRAGMA table_info(used_run_tokens)');
  const usedTokenCols = new Set(usedTokensInfo.rows.map((r) => String(r.name).toLowerCase()));
  await addColumnIfMissing(
    usedTokenCols,
    'payload_hash',
    'ALTER TABLE used_run_tokens ADD COLUMN payload_hash TEXT'
  );

  // Deduplicate legacy scores before ensuring unique index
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
    CREATE INDEX IF NOT EXISTS idx_scores_score ON scores(score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_mode_score ON scores(mode, game_mode, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_mode_car_score ON scores(mode, game_mode, car_spec, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_car_score ON scores(car_spec, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_multiplayer_matches_created_at ON multiplayer_matches(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_settled_runs_user_created ON settled_runs(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_settled_runs_created_at ON settled_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_used_run_tokens_expires_at ON used_run_tokens(expires_at);
  `);

  const nowMs = Date.now();

  if (currentVersion < 2) {
    if (userCols.has('avatar')) {
      await client.execute({
        sql: `INSERT OR IGNORE INTO user_avatars (user_id, avatar, updated_at)
              SELECT id, avatar, ? FROM users WHERE avatar IS NOT NULL AND avatar != ''`,
        args: [nowMs],
      });
      await tryDropColumn(
        'users',
        userCols,
        'avatar',
        'UPDATE users SET avatar = NULL WHERE avatar IS NOT NULL'
      );
    }

    if (scoreCols.has('ghost_json')) {
      await client.execute(`
        INSERT OR IGNORE INTO score_ghosts (score_id, ghost_json, updated_at)
        SELECT id, ghost_json, created_at FROM scores WHERE ghost_json IS NOT NULL AND ghost_json != ''
      `);
      await tryDropColumn(
        'scores',
        scoreCols,
        'ghost_json',
        'UPDATE scores SET ghost_json = NULL WHERE ghost_json IS NOT NULL'
      );
    }

    if (await tableExists('user_missions')) {
      const nowDate = new Date(nowMs);
      const dailyKey = getDailyPeriodKey(nowDate);
      const weeklyKey = getWeeklyPeriodKey(nowDate);
      const mRes = await client.execute({
        sql: `SELECT user_id, mission_id, period_key, progress, completed, reward_claimed
              FROM user_missions WHERE period_key IN (?, ?)`,
        args: [dailyKey, weeklyKey],
      });
      if (mRes.rows.length > 0) {
        const grouped = new Map<number, StoredMissionsMap>();
        for (const r of mRes.rows) {
          const uid = Number(r.user_id);
          const key = `${String(r.mission_id)}:${String(r.period_key)}`;
          if (!isAllowedMissionMapKey(key)) continue;
          const map = grouped.get(uid) ?? (Object.create(null) as StoredMissionsMap);
          map[key] = {
            p: Math.max(0, Number(r.progress ?? 0)),
            c: Number(r.completed ?? 0) === 1 ? 1 : 0,
            r: Number(r.reward_claimed ?? 0) === 1 ? 1 : 0,
          };
          grouped.set(uid, map);
        }
        for (const [uid, legacyMap] of grouped.entries()) {
          const uRes = await client.execute({
            sql: 'SELECT missions_json FROM users WHERE id = ?',
            args: [uid],
          });
          const uRow = uRes.rows[0];
          if (!uRow) continue;
          const currentMap = parseMissionsJson(
            uRow.missions_json !== null && uRow.missions_json !== undefined
              ? String(uRow.missions_json)
              : null
          );
          let changed = false;
          for (const [k, legacyEntry] of Object.entries(legacyMap)) {
            const prev = currentMap[k];
            if (!prev) {
              currentMap[k] = legacyEntry;
              changed = true;
            } else {
              const merged: StoredMissionEntry = {
                p: Math.max(prev.p, legacyEntry.p),
                c: prev.c || legacyEntry.c ? 1 : 0,
                r: prev.r || legacyEntry.r ? 1 : 0,
              };
              if (merged.p !== prev.p || merged.c !== prev.c || merged.r !== prev.r) {
                currentMap[k] = merged;
                changed = true;
              }
            }
          }
          if (changed) {
            await client.execute({
              sql: 'UPDATE users SET missions_json = ? WHERE id = ?',
              args: [JSON.stringify(currentMap), uid],
            });
          }
        }
      }
      await client.execute('DROP TABLE IF EXISTS user_missions');
    }

    const hasUnlockedTable = await tableExists('unlocked_cars');
    const hasUpgradesTable = await tableExists('car_upgrades');
    if (hasUnlockedTable || hasUpgradesTable) {
      const legacyUnlockedByUser = new Map<number, string[]>();
      const legacyUpgradesByUser = new Map<
        number,
        Record<string, ReturnType<typeof sanitizeUpgrades>>
      >();
      const touchedUsers = new Set<number>();

      if (hasUnlockedTable) {
        const uRes = await client.execute('SELECT user_id, car_spec FROM unlocked_cars');
        for (const r of uRes.rows) {
          const uid = Number(r.user_id);
          const carId = String(r.car_spec ?? '');
          if (!VALID_CAR_IDS.has(carId)) continue;
          touchedUsers.add(uid);
          const list = legacyUnlockedByUser.get(uid);
          if (list) list.push(carId);
          else legacyUnlockedByUser.set(uid, [carId]);
        }
      }

      if (hasUpgradesTable) {
        const upRes = await client.execute(
          'SELECT user_id, car_spec, engine, nitro, tires, armor FROM car_upgrades'
        );
        for (const r of upRes.rows) {
          const uid = Number(r.user_id);
          const carId = String(r.car_spec ?? '');
          if (!VALID_CAR_IDS.has(carId)) continue;
          touchedUsers.add(uid);
          const map = legacyUpgradesByUser.get(uid) ?? Object.create(null);
          map[carId] = sanitizeUpgrades({
            engine: Number(r.engine ?? 0),
            nitro: Number(r.nitro ?? 0),
            tires: Number(r.tires ?? 0),
            armor: Number(r.armor ?? 0),
          });
          legacyUpgradesByUser.set(uid, map);
        }
      }

      for (const uid of touchedUsers) {
        const userRes = await client.execute({
          sql: 'SELECT garage_json FROM users WHERE id = ?',
          args: [uid],
        });
        const userRow = userRes.rows[0];
        if (!userRow) continue;
        const rawJson =
          userRow.garage_json !== null && userRow.garage_json !== undefined
            ? String(userRow.garage_json)
            : null;
        const existing = parseStoredGarage(rawJson);
        const mergedUpgrades = mergeUpgradeMaps(
          existing.upgrades,
          legacyUpgradesByUser.get(uid) ?? {}
        );
        const mergedUnlocked = Array.from(
          new Set<string>([
            ...STARTER_CAR_IDS,
            ...existing.unlockedCars,
            ...(legacyUnlockedByUser.get(uid) ?? []),
          ])
        ).filter((id) => VALID_CAR_IDS.has(id));
        const nextGarage = sanitizeGarageState({
          ...existing,
          upgrades: mergedUpgrades,
          unlockedCars: mergedUnlocked,
        });
        await client.execute({
          sql: 'UPDATE users SET garage_json = ? WHERE id = ?',
          args: [JSON.stringify(nextGarage), uid],
        });
      }

      if (hasUnlockedTable) await client.execute('DROP TABLE IF EXISTS unlocked_cars');
      if (hasUpgradesTable) await client.execute('DROP TABLE IF EXISTS car_upgrades');
    }

    // Backfill mode_bests_json and is_grandmaster from solo scores.
    const [allUsersRes, bestsRes] = await client.batch(
      [
        'SELECT id, garage_json FROM users',
        `SELECT user_id, game_mode, MAX(score) AS best
         FROM scores WHERE mode = 'solo' GROUP BY user_id, game_mode`,
      ],
      'read'
    );
    const bestsByUser = new Map<number, ModeBestScores>();
    for (const r of bestsRes.rows) {
      const uid = Number(r.user_id);
      const gm = String(r.game_mode ?? '');
      const sc = Math.max(0, Math.floor(Number(r.best ?? 0)));
      const entry = bestsByUser.get(uid) ?? { ...EMPTY_MODE_BEST_SCORES };
      if (gm === 'classic' || gm === 'blitz' || gm === 'endless' || gm === 'hardcore') {
        entry[gm] = Math.max(entry[gm], sc);
      }
      bestsByUser.set(uid, entry);
    }

    const backfillWrites: InStatement[] = [];
    for (const r of allUsersRes.rows) {
      const uid = Number(r.id);
      const garage = parseStoredGarage(
        r.garage_json !== null && r.garage_json !== undefined ? String(r.garage_json) : null
      );
      const unlocked = mergeUnlockedCars(garage);
      const modeBests = bestsByUser.get(uid) ?? { ...EMPTY_MODE_BEST_SCORES };
      const isGm = isGrandmasterEligible({
        unlockedCount: unlocked.length,
        totalCars: CAR_SPECS.length,
        modeBestScores: modeBests,
      });
      backfillWrites.push({
        sql: 'UPDATE users SET mode_bests_json = ?, is_grandmaster = ? WHERE id = ?',
        args: [JSON.stringify(modeBests), isGm ? 1 : 0, uid],
      });
    }
    if (backfillWrites.length > 0) {
      await client.batch(backfillWrites, 'write');
    }
  }

  // Existing DB-backed is_founder flags (e.g. legacy Founder row) are preserved untouched.
  // No username-based backfill is performed.
  await client.execute({
    sql: `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [String(SCHEMA_VERSION)],
  });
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

export function getDbMode(): 'turso' | 'local' {
  return isRemoteDb ? 'turso' : 'local';
}

export async function initDb(): Promise<void> {
  if (!isRemoteDb) {
    await runSchemaInit();
    await applyConfiguredFounderId();
    console.log('Database initialized (local SQLite).');
    return;
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await withTimeout(
        (async () => {
          await runSchemaInit();
          await applyConfiguredFounderId();
        })(),
        REMOTE_INIT_TIMEOUT_MS,
        'Remote Turso init'
      );
      console.log('Database initialized (remote Turso).');
      return;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < 2) {
        console.warn(`Remote Turso init attempt ${attempt} failed (${msg}); retrying...`);
        await new Promise((r) => setTimeout(r, 800));
      }
    }
  }

  if (process.env.NODE_ENV === 'production') {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  console.warn(
    'Remote Turso database unreachable during startup; falling back to local SQLite:',
    lastErr instanceof Error ? lastErr.message : lastErr
  );
  client = createLocalDbClient();
  isRemoteDb = false;
  await runSchemaInit();
  await applyConfiguredFounderId();
  console.log('Database initialized (local SQLite fallback).');
}

export function startMaintenancePruning(): void {
  if (maintenanceTimer) return;
  maintenanceTimer = setInterval(() => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    const now = Date.now();
    void Promise.all([pruneExpiredSessions(now), pruneOldRecords(now)])
      .catch((err) => {
        console.error('Scheduled DB maintenance pruning failed:', err);
      })
      .finally(() => {
        maintenanceRunning = false;
      });
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();
}

export function stopMaintenancePruning(): void {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
}

function mapUserRow(row: Row): DbUser {
  return {
    id: Number(row.id),
    username: String(row.username),
    username_lower: String(row.username_lower),
    password_hash: String(row.password_hash),
    credits: Number(row.credits ?? 0),
    career_xp: Number(row.career_xp ?? 0),
    total_distance_km: Number(row.total_distance_km ?? 0),
    total_takedowns: Number(row.total_takedowns ?? 0),
    total_near_misses: Number(row.total_near_misses ?? 0),
    total_bosses: Number(row.total_bosses ?? 0),
    total_runs: Number(row.total_runs ?? 0),
    best_score: Number(row.best_score ?? 0),
    garage_json:
      row.garage_json !== null && row.garage_json !== undefined ? String(row.garage_json) : null,
    missions_json:
      row.missions_json !== null && row.missions_json !== undefined
        ? String(row.missions_json)
        : null,
    mode_bests_json:
      row.mode_bests_json !== null && row.mode_bests_json !== undefined
        ? String(row.mode_bests_json)
        : null,
    is_grandmaster: Number(row.is_grandmaster ?? 0) === 1 ? 1 : 0,
    token_version: Math.max(0, Math.floor(Number(row.token_version ?? 0))),
    is_founder: Number(row.is_founder ?? 0) === 1 ? 1 : 0,
    created_at: Number(row.created_at),
  };
}

export async function getUserAvatarRecord(userId: number): Promise<UserAvatarRecord> {
  const now = Date.now();
  const cached = avatarCache.get(userId);
  if (cached && cached.expiresAt > now) {
    avatarCache.delete(userId);
    avatarCache.set(userId, cached);
    return cached.record;
  }
  if (cached) {
    avatarCacheBytes -= cached.byteSize;
    avatarCache.delete(userId);
  }

  const missingUntil = missingAvatarCache.get(userId);
  if (missingUntil && missingUntil > now) {
    missingAvatarCache.delete(userId);
    missingAvatarCache.set(userId, missingUntil);
    return {
      avatar: null,
      updatedAt: 0,
      etag: makeAvatarEtag(null, 0),
    };
  }
  if (missingUntil) {
    missingAvatarCache.delete(userId);
  }

  const res = await client.execute({
    sql: 'SELECT avatar, updated_at FROM user_avatars WHERE user_id = ? LIMIT 1',
    args: [userId],
  });
  const row = res.rows[0];
  const avatar =
    row && row.avatar !== null && row.avatar !== undefined ? String(row.avatar) : null;
  const updatedAt = row ? Number(row.updated_at ?? 0) : 0;
  const record: UserAvatarRecord = {
    avatar,
    updatedAt,
    etag: makeAvatarEtag(avatar, updatedAt),
  };
  setAvatarCache(userId, record);
  return record;
}

export async function getUserAvatar(userId: number): Promise<string | null> {
  const record = await getUserAvatarRecord(userId);
  return record.avatar;
}

export async function getUserPublicAvatar(userId: number): Promise<string | null> {
  const record = await getUserAvatarRecord(userId);
  return formatPublicAvatar(userId, record.avatar, record.etag);
}

async function batchGetPublicAvatars(userIds: number[]): Promise<Map<number, string | null>> {
  const uniqueIds = Array.from(new Set(userIds));
  const now = Date.now();
  const out = new Map<number, string | null>();
  const missing: number[] = [];

  for (const uid of uniqueIds) {
    const cached = avatarCache.get(uid);
    if (cached && cached.expiresAt > now) {
      avatarCache.delete(uid);
      avatarCache.set(uid, cached);
      out.set(uid, formatPublicAvatar(uid, cached.record.avatar, cached.record.etag));
      continue;
    }
    const missingUntil = missingAvatarCache.get(uid);
    if (missingUntil && missingUntil > now) {
      out.set(uid, null);
      continue;
    }
    missing.push(uid);
  }

  if (missing.length > 0) {
    const placeholders = missing.map(() => '?').join(', ');
    const res = await client.execute({
      sql: `SELECT user_id, avatar, updated_at FROM user_avatars WHERE user_id IN (${placeholders})`,
      args: missing,
    });
    const foundSet = new Set<number>();
    for (const r of res.rows) {
      const uid = Number(r.user_id);
      const avatar = r.avatar !== null && r.avatar !== undefined ? String(r.avatar) : null;
      const updatedAt = Number(r.updated_at ?? 0);
      const etag = makeAvatarEtag(avatar, updatedAt);
      foundSet.add(uid);
      out.set(uid, formatPublicAvatar(uid, avatar, etag));
      setAvatarCache(uid, { avatar, updatedAt, etag });
    }
    for (const uid of missing) {
      if (!foundSet.has(uid)) {
        out.set(uid, null);
        setMissingAvatarCache(uid, now);
      }
    }
  }

  return out;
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
  const parsed = parseStoredGarage(user.garage_json);
  const unlockedCars = mergeUnlockedCars(parsed);
  return {
    ...parsed,
    unlockedCars,
  };
}

export function extractMissionsView(
  missionsJson: string | null | undefined,
  now = new Date()
): MissionProgressView[] {
  const dailyKey = getDailyPeriodKey(now);
  const weeklyKey = getWeeklyPeriodKey(now);
  const map = parseMissionsJson(missionsJson);

  return MISSION_CATALOG.map((def) => {
    const periodKey = def.cadence === 'daily' ? dailyKey : weeklyKey;
    const saved = map[`${def.id}:${periodKey}`];
    const progress = saved ? Math.min(def.target, saved.p) : 0;
    const completed = saved ? saved.c === 1 || progress >= def.target : false;
    return {
      ...def,
      progress: def.metric === 'distanceKm' ? Number(progress.toFixed(2)) : Math.floor(progress),
      completed,
      periodKey,
    };
  });
}

export async function findUserByUsernameLower(usernameLower: string): Promise<DbUser | undefined> {
  const result = await client.execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE username_lower = ? LIMIT 1`,
    args: [usernameLower],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function findUserById(id: number): Promise<DbUser | undefined> {
  const result = await client.execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function getUserTokenVersion(userId: number): Promise<number | null> {
  const res = await client.execute({
    sql: 'SELECT token_version FROM users WHERE id = ? LIMIT 1',
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return Math.max(0, Math.floor(Number(row.token_version ?? 0)));
}

export async function incrementTokenVersion(userId: number): Promise<number | null> {
  const res = await client.execute({
    sql: 'UPDATE users SET token_version = token_version + 1 WHERE id = ? RETURNING token_version',
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return Math.max(0, Math.floor(Number(row.token_version ?? 0)));
}

export async function consumeRunNonce(
  nonce: string,
  scope: 'settle' | 'leaderboard',
  userId: number,
  expiresAt: number,
  payloadHash?: string
): Promise<ConsumeRunNonceResult> {
  const cleanHash =
    typeof payloadHash === 'string' && payloadHash.trim().length > 0
      ? payloadHash.trim().slice(0, 128)
      : null;

  const existingRes = await client.execute({
    sql: 'SELECT scope, user_id, payload_hash FROM used_run_tokens WHERE nonce = ?',
    args: [nonce],
  });
  for (const r of existingRes.rows) {
    const rowScope = String(r.scope);
    const rowUserId = Number(r.user_id);
    const rowHash =
      r.payload_hash !== null && r.payload_hash !== undefined ? String(r.payload_hash) : null;
    if (rowUserId !== userId) {
      return { ok: false, reason: 'payload_mismatch' };
    }
    if (rowScope === scope) {
      return { ok: false, reason: 'duplicate' };
    }
    if (cleanHash && rowHash && rowHash !== cleanHash) {
      return { ok: false, reason: 'payload_mismatch' };
    }
  }

  const res = await client.execute({
    sql: `INSERT OR IGNORE INTO used_run_tokens (nonce, scope, user_id, expires_at, used_at, payload_hash)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [nonce, scope, userId, expiresAt, Date.now(), cleanHash],
  });
  if (Number(res.rowsAffected ?? 0) === 0) {
    return { ok: false, reason: 'duplicate' };
  }

  // Verify payload hash matches across settle and leaderboard scopes.
  if (cleanHash) {
    const otherScope = scope === 'settle' ? 'leaderboard' : 'settle';
    const checkRes = await client.execute({
      sql: 'SELECT user_id, payload_hash FROM used_run_tokens WHERE nonce = ? AND scope = ? LIMIT 1',
      args: [nonce, otherScope],
    });
    const otherRow = checkRes.rows[0];
    if (otherRow) {
      const otherUserId = Number(otherRow.user_id);
      const otherHash =
        otherRow.payload_hash !== null && otherRow.payload_hash !== undefined
          ? String(otherRow.payload_hash)
          : null;
      if (otherUserId !== userId || (otherHash && otherHash !== cleanHash)) {
        await releaseRunNonce(nonce, scope);
        return { ok: false, reason: 'payload_mismatch' };
      }
    }
  }

  return { ok: true };
}

export async function releaseRunNonce(
  nonce: string,
  scope: 'settle' | 'leaderboard'
): Promise<void> {
  await client.execute({
    sql: 'DELETE FROM used_run_tokens WHERE nonce = ? AND scope = ?',
    args: [nonce, scope],
  });
}

export async function upsertActiveSoloRun(
  userId: number,
  nonce: string,
  startedAt: number,
  expiresAt: number
): Promise<void> {
  const now = Date.now();
  await client.execute({
    sql: `INSERT INTO active_solo_runs (user_id, nonce, started_at, expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            nonce = excluded.nonce,
            started_at = excluded.started_at,
            expires_at = excluded.expires_at
          WHERE excluded.started_at >= active_solo_runs.started_at
             OR active_solo_runs.expires_at <= ?`,
    args: [userId, nonce, startedAt, expiresAt, now],
  });
}

export async function getActiveSoloRun(
  userId: number
): Promise<{ nonce: string; startedAt: number; expiresAt: number } | null> {
  const res = await client.execute({
    sql: 'SELECT nonce, started_at, expires_at FROM active_solo_runs WHERE user_id = ? LIMIT 1',
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  const nonce = typeof row.nonce === 'string' ? row.nonce : String(row.nonce ?? '');
  const startedAt = Number(row.started_at ?? 0);
  const expiresAt = Number(row.expires_at ?? 0);
  if (!nonce || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return null;
  }
  return {
    nonce,
    startedAt: Number.isFinite(startedAt) ? startedAt : 0,
    expiresAt,
  };
}

export async function clearActiveSoloRun(userId: number): Promise<void> {
  await client.execute({
    sql: 'DELETE FROM active_solo_runs WHERE user_id = ?',
    args: [userId],
  });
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

export async function isSessionHashValid(idHash: string, now = Date.now()): Promise<boolean> {
  if (!idHash) return false;
  const res = await client.execute({
    sql: 'SELECT 1 FROM sessions WHERE id_hash = ? AND expires_at > ? LIMIT 1',
    args: [idHash, now],
  });
  return res.rows.length > 0;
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
            u.id, u.username, u.username_lower, u.password_hash,
            u.credits, u.career_xp, u.total_distance_km, u.total_takedowns,
            u.total_near_misses, u.total_bosses, u.total_runs, u.best_score,
            u.garage_json, u.missions_json, u.mode_bests_json, u.is_grandmaster,
            u.token_version, u.is_founder, u.created_at
          FROM sessions s
          INNER JOIN users u ON u.id = s.user_id
          WHERE s.id_hash = ? AND s.expires_at > ?
          LIMIT 1`,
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
    sql: `DELETE FROM sessions
          WHERE id_hash IN (
            SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT ?
          )`,
    args: [now, PRUNE_BATCH_LIMIT],
  });
}

export async function pruneOldRecords(now = Date.now()): Promise<void> {
  const cutoff = now - RETENTION_MS;
  await client.batch(
    [
      {
        sql: `DELETE FROM settled_runs
              WHERE run_key IN (
                SELECT run_key FROM settled_runs WHERE created_at < ? LIMIT ?
              )`,
        args: [cutoff, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM multiplayer_matches
              WHERE id IN (
                SELECT id FROM multiplayer_matches WHERE created_at < ? LIMIT ?
              )`,
        args: [cutoff, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM used_run_tokens
              WHERE rowid IN (
                SELECT rowid FROM used_run_tokens WHERE expires_at < ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM active_solo_runs
              WHERE user_id IN (
                SELECT user_id FROM active_solo_runs WHERE expires_at <= ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
    ],
    'write'
  );
}

export async function createUser(
  username: string,
  usernameLower: string,
  passwordHash: string,
  avatar: string | null = null,
  initialGarage?: CloudGarageState
): Promise<DbUser> {
  const now = Date.now();
  const starterSet = new Set<string>(STARTER_CAR_IDS);
  const filteredCustomizations: Record<string, CarCustomization> = {};
  if (initialGarage?.customizations && typeof initialGarage.customizations === 'object') {
    for (const [carId, custom] of Object.entries(initialGarage.customizations)) {
      if (starterSet.has(carId)) {
        filteredCustomizations[carId] = custom;
      }
    }
  }
  const safeSelectedCar =
    initialGarage?.selectedCar && starterSet.has(initialGarage.selectedCar)
      ? initialGarage.selectedCar
      : STARTER_CAR_IDS[0];
  const cleanGarage = sanitizeGarageState({
    selectedCar: safeSelectedCar,
    customizations: filteredCustomizations,
    upgrades: {},
    unlockedCars: [...STARTER_CAR_IDS],
  });
  const garageJson = JSON.stringify(cleanGarage);
  const modeBestsJson = JSON.stringify(EMPTY_MODE_BEST_SCORES);
  // Founder privileges are never granted automatically on public signup.
  const isFounder = 0;

  const insertRes = await client.execute({
    sql: `INSERT INTO users (
            username, username_lower, password_hash,
            credits, career_xp, total_distance_km, total_takedowns,
            total_near_misses, total_bosses, total_runs, best_score,
            garage_json, missions_json, mode_bests_json, is_grandmaster,
            token_version, is_founder, created_at
          ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, NULL, ?, 0, 0, ?, ?)
          RETURNING id`,
    args: [username, usernameLower, passwordHash, garageJson, modeBestsJson, isFounder, now],
  });
  const userId = Number(insertRes.rows[0]?.id ?? insertRes.lastInsertRowid);

  if (avatar) {
    await client.execute({
      sql: `INSERT INTO user_avatars (user_id, avatar, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET avatar = excluded.avatar, updated_at = excluded.updated_at`,
      args: [userId, avatar, now],
    });
    setAvatarCache(userId, {
      avatar,
      updatedAt: now,
      etag: makeAvatarEtag(avatar, now),
    });
  } else {
    setMissingAvatarCache(userId, now);
  }

  return {
    id: userId,
    username,
    username_lower: usernameLower,
    password_hash: passwordHash,
    credits: 0,
    career_xp: 0,
    total_distance_km: 0,
    total_takedowns: 0,
    total_near_misses: 0,
    total_bosses: 0,
    total_runs: 0,
    best_score: 0,
    garage_json: garageJson,
    missions_json: null,
    mode_bests_json: modeBestsJson,
    is_grandmaster: 0,
    token_version: 0,
    is_founder: isFounder,
    created_at: now,
  };
}

export async function updateUserProfile(params: {
  userId: number;
  username: string;
  usernameLower: string;
  previousUsername?: string;
  avatar: string | null;
  passwordHash?: string;
}): Promise<DbUser | undefined> {
  const now = Date.now();
  const usernameChanged = params.username !== params.previousUsername;
  const statements: InStatement[] = [];

  if (params.passwordHash) {
    // Rotate token_version and clear all sessions atomically on password change
    statements.push({
      sql: `UPDATE users
            SET username = ?, username_lower = ?, password_hash = ?,
                token_version = token_version + 1
            WHERE id = ?`,
      args: [params.username, params.usernameLower, params.passwordHash, params.userId],
    });
    statements.push({
      sql: 'DELETE FROM sessions WHERE user_id = ?',
      args: [params.userId],
    });
  } else if (usernameChanged) {
    statements.push({
      sql: 'UPDATE users SET username = ?, username_lower = ? WHERE id = ?',
      args: [params.username, params.usernameLower, params.userId],
    });
  }

  if (params.avatar) {
    statements.push({
      sql: `INSERT INTO user_avatars (user_id, avatar, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET avatar = excluded.avatar, updated_at = excluded.updated_at`,
      args: [params.userId, params.avatar, now],
    });
  } else {
    statements.push({
      sql: 'DELETE FROM user_avatars WHERE user_id = ?',
      args: [params.userId],
    });
  }

  if (usernameChanged) {
    statements.push({
      sql: 'UPDATE scores SET username = ? WHERE user_id = ?',
      args: [params.username, params.userId],
    });
  }

  await client.batch(statements, 'write');

  setAvatarCache(params.userId, {
    avatar: params.avatar,
    updatedAt: params.avatar ? now : 0,
    etag: makeAvatarEtag(params.avatar, params.avatar ? now : 0),
  });

  if (usernameChanged) {
    invalidateLeaderboardCache();
    invalidateGhostCache();
  }

  return findUserById(params.userId);
}

export async function getUserMissions(
  userId: number,
  now = new Date()
): Promise<MissionProgressView[]> {
  const result = await client.execute({
    sql: 'SELECT missions_json FROM users WHERE id = ? LIMIT 1',
    args: [userId],
  });
  const row = result.rows[0];
  const raw =
    row && row.missions_json !== null && row.missions_json !== undefined
      ? String(row.missions_json)
      : null;
  return extractMissionsView(raw, now);
}

export async function getUserModeBestScores(userId: number): Promise<ModeBestScores> {
  const res = await client.execute({
    sql: 'SELECT mode_bests_json FROM users WHERE id = ? LIMIT 1',
    args: [userId],
  });
  const row = res.rows[0];
  return extractModeBestScores(
    row && row.mode_bests_json !== null && row.mode_bests_json !== undefined
      ? String(row.mode_bests_json)
      : null
  );
}

export async function getUserSettings(userId: number): Promise<UserSettings | null> {
  const res = await client.execute({
    sql: `SELECT solo_mode, is_muted, auto_accelerate, tilt_enabled, haptics_enabled, ghost_enabled
          FROM user_settings WHERE user_id = ? LIMIT 1`,
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return sanitizeUserSettings({
    soloMode: String(row.solo_mode) as SoloGameMode,
    isMuted: Number(row.is_muted) === 1,
    autoAccelerate: Number(row.auto_accelerate) === 1,
    tiltEnabled: Number(row.tilt_enabled) === 1,
    hapticsEnabled: Number(row.haptics_enabled) === 1,
    ghostEnabled: Number(row.ghost_enabled) === 1,
  });
}

export async function saveUserSettings(
  userId: number,
  rawSettings: Partial<UserSettings>
): Promise<UserSettings> {
  const clean = sanitizeUserSettings(rawSettings);
  await client.execute({
    sql: `INSERT INTO user_settings (
            user_id, solo_mode, is_muted, auto_accelerate, tilt_enabled, haptics_enabled, ghost_enabled, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            solo_mode = excluded.solo_mode,
            is_muted = excluded.is_muted,
            auto_accelerate = excluded.auto_accelerate,
            tilt_enabled = excluded.tilt_enabled,
            haptics_enabled = excluded.haptics_enabled,
            ghost_enabled = excluded.ghost_enabled,
            updated_at = excluded.updated_at
          WHERE user_settings.solo_mode != excluded.solo_mode
             OR user_settings.is_muted != excluded.is_muted
             OR user_settings.auto_accelerate != excluded.auto_accelerate
             OR user_settings.tilt_enabled != excluded.tilt_enabled
             OR user_settings.haptics_enabled != excluded.haptics_enabled
             OR user_settings.ghost_enabled != excluded.ghost_enabled`,
    args: [
      userId,
      clean.soloMode,
      clean.isMuted ? 1 : 0,
      clean.autoAccelerate ? 1 : 0,
      clean.tiltEnabled ? 1 : 0,
      clean.hapticsEnabled ? 1 : 0,
      clean.ghostEnabled ? 1 : 0,
      Date.now(),
    ],
  });
  return clean;
}

export async function recordMultiplayerMatch(params: {
  roomCode: string;
  gameMode: SoloGameMode;
  trackSeed: number;
  isPublic: boolean;
  standings: unknown[];
}): Promise<void> {
  if (!Array.isArray(params.standings) || params.standings.length < 2) {
    return;
  }
  const now = Date.now();
  await client.execute({
    sql: `INSERT INTO multiplayer_matches (
            room_code, game_mode, track_seed, is_public, standings_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      params.roomCode.slice(0, 16),
      VALID_GAME_MODES.has(params.gameMode) ? params.gameMode : 'classic',
      Math.floor(Number(params.trackSeed) || 0),
      params.isPublic ? 1 : 0,
      JSON.stringify(params.standings),
      now,
    ],
  });
}

export async function getUserGrandmasterSummary(user: DbUser) {
  // Re-read row so post-PB responses see committed mode_bests_json.
  const res = await client.execute({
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

    // Keep server-owned upgrades and unlocks intact.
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

function rowToDriverStats(row: Row): DriverStats {
  return {
    credits: Math.max(0, Math.floor(Number(row.credits ?? 0))),
    careerXp: Math.max(0, Math.floor(Number(row.career_xp ?? 0))),
    totalDistanceKm: Number(Number(row.total_distance_km ?? 0).toFixed(2)),
    totalTakedowns: Math.max(0, Math.floor(Number(row.total_takedowns ?? 0))),
    totalNearMisses: Math.max(0, Math.floor(Number(row.total_near_misses ?? 0))),
    totalBosses: Math.max(0, Math.floor(Number(row.total_bosses ?? 0))),
    totalRuns: Math.max(0, Math.floor(Number(row.total_runs ?? 0))),
    bestScore: Math.max(0, Math.floor(Number(row.best_score ?? 0))),
  };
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

    // Atomic increments avoid clobbering concurrent purchases or settlements.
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
      // Concurrent missions_json change or duplicate run_key; retry.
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

  const res = await client.execute({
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
  const cacheKey = `${carFilter}:${modeFilter}`;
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
  const [rowsRes, countRes] = await client.batch(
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
  const cacheKey = `${gameMode}:${validCar ?? '__any__'}`;
  const now = Date.now();
  const cached = getBoundedCache(ghostCache, cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.ghost;
  }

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
