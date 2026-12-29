import { createClient, type Client, type Row } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import {
  CarCustomization,
  STARTER_CAR_IDS,
  VALID_CAR_IDS,
  getCarSpec,
  sanitizeCustomization,
} from '../../src/game/vehicles.ts';
import {
  CloudGarageState,
  DriverStats,
  EMPTY_MODE_BEST_SCORES,
  GhostSample,
  MISSION_CATALOG,
  MissionProgressView,
  ModeBestScores,
  SoloGameMode,
  VALID_GAME_MODES,
  getDailyPeriodKey,
  getWeeklyPeriodKey,
  sanitizeGarageState,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from '../../src/game/progression.ts';
import type { UserSettings } from '../../src/game/types.ts';
import {
  applyConfiguredFounderId,
  runSchemaInit,
  type SchemaStoredMissionEntry,
  type SchemaStoredMissionsMap,
} from './schema.ts';

export const OPTIMISTIC_WRITE_MAX_RETRIES = 3;
export const SETTLE_WRITE_MAX_RETRIES = 5;
export const REMOTE_INIT_TIMEOUT_MS = 10_000;

export const VALID_MISSION_IDS = new Set<string>(MISSION_CATALOG.map((m) => m.id));
export const VALID_PERIOD_KEY_RE = /^\d{4}-(?:\d{2}-\d{2}|W\d{2})$/;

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

export type StoredMissionEntry = SchemaStoredMissionEntry;
export type StoredMissionsMap = SchemaStoredMissionsMap;

export type ConsumeRunNonceResult =
  | { ok: true }
  | { ok: false; reason: 'duplicate' | 'payload_mismatch' };

export interface VerifiedMultiplayerRunRow {
  matchId: string;
  roomCode: string;
  userId: number;
  gameMode: SoloGameMode;
  carSpec: string;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  raceStartedAt: number;
  expiresAt: number;
}

type CompactGhostSample = [number, number, number] | [number, number, number, 1];
interface CompactGhostPayload {
  c: CarCustomization;
  s: CompactGhostSample[];
}

function createLocalDbClient(): Client {
  const customPath = process.env.REDLINE_DB_PATH?.trim();
  const dbPath = customPath
    ? path.resolve(customPath)
    : path.join(path.resolve(process.cwd(), 'data'), 'redline.db');
  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return createClient({
    url: `file:${dbPath}`,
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

export function getDbClient(): Client {
  return client;
}

export function getDbMode(): 'turso' | 'local' {
  return isRemoteDb ? 'turso' : 'local';
}

export const USER_SELECT_COLS = `
  id, username, username_lower, password_hash,
  credits, career_xp, total_distance_km, total_takedowns,
  total_near_misses, total_bosses, total_runs, best_score,
  garage_json, missions_json, mode_bests_json, is_grandmaster,
  token_version, is_founder, created_at
`;

export function isAllowedMissionMapKey(key: string): boolean {
  const sepIdx = key.indexOf(':');
  if (sepIdx <= 0 || sepIdx === key.length - 1) return false;
  const missionId = key.slice(0, sepIdx);
  const periodKey = key.slice(sepIdx + 1);
  return VALID_MISSION_IDS.has(missionId) && VALID_PERIOD_KEY_RE.test(periodKey);
}

export function parseMissionsJson(raw: string | null | undefined): StoredMissionsMap {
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

export function parseStoredGarage(raw: string | null | undefined): CloudGarageState {
  if (!raw) return sanitizeGarageState({});
  try {
    return sanitizeGarageState(JSON.parse(raw));
  } catch {
    return sanitizeGarageState({});
  }
}

export function mergeUnlockedCars(garage: CloudGarageState): string[] {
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

export function encodeGhostPayload(custom: CarCustomization, samples: GhostSample[]): string {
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

export function parseGhostPayload(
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

const schemaHelpers = {
  isAllowedMissionMapKey,
  parseMissionsJson,
  parseStoredGarage,
  mergeUnlockedCars,
  mergeUpgradeMaps,
};

export async function initDb(): Promise<void> {
  if (!isRemoteDb) {
    await runSchemaInit(client, schemaHelpers);
    await applyConfiguredFounderId(client);
    console.log('Database initialized (local SQLite).');
    return;
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await withTimeout(
        (async () => {
          await runSchemaInit(client, schemaHelpers);
          await applyConfiguredFounderId(client);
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
  await runSchemaInit(client, schemaHelpers);
  await applyConfiguredFounderId(client);
  console.log('Database initialized (local SQLite fallback).');
}

export function mapUserRow(row: Row): DbUser {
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

export function rowToDriverStats(row: Row): DriverStats {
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
