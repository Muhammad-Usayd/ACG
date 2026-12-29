import crypto from 'crypto';
import { getCarSpec, VALID_CAR_IDS } from '../../src/game/vehicles.ts';
import type { GhostReplay, SoloGameMode } from '../../src/game/progression.ts';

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

export const LEADERBOARD_CACHE_TTL_MS = 60_000;
export const GHOST_CACHE_TTL_MS = 120_000;
export const AVATAR_CACHE_TTL_MS = 5 * 60_000;
export const MISSING_AVATAR_CACHE_TTL_MS = 60_000;
export const LEADERBOARD_CACHE_DISPLAY_LIMIT = 50;
const MAX_CACHE_ENTRIES = 200;
const MAX_AVATAR_CACHE_ENTRIES = 240;
const MAX_AVATAR_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_MISSING_AVATAR_CACHE_ENTRIES = 500;

export interface CachedLeaderboard {
  expiresAt: number;
  carFilter: string;
  modeFilter: string;
  entries: Omit<LeaderboardEntry, 'avatar'>[];
  totalPlayers: number;
}

export interface CachedGhost {
  expiresAt: number;
  ghost: GhostReplay | null;
  score: number;
}

export interface CachedAvatar {
  expiresAt: number;
  record: UserAvatarRecord;
  byteSize: number;
}

export const leaderboardCache = new Map<string, CachedLeaderboard>();
export const ghostCache = new Map<string, CachedGhost>();
export const avatarCache = new Map<number, CachedAvatar>();
export const missingAvatarCache = new Map<number, number>();
let avatarCacheBytes = 0;

export function makeLeaderboardKey(carFilter: string, modeFilter: string): string {
  return `${carFilter}:${modeFilter}`;
}

export function makeGhostKey(gameMode: SoloGameMode, carSpec?: string): string {
  const validCar = carSpec && VALID_CAR_IDS.has(carSpec) ? carSpec : undefined;
  return `${gameMode}:${validCar ?? '__any__'}`;
}

export function getBoundedCache<T>(map: Map<string, T>, key: string): T | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

export function setBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(key);
  map.set(key, value);
}

export function makeAvatarEtag(avatar: string | null, updatedAt: number): string {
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

export function setMissingAvatarCache(userId: number, now = Date.now()): void {
  if (missingAvatarCache.size >= MAX_MISSING_AVATAR_CACHE_ENTRIES && !missingAvatarCache.has(userId)) {
    const oldest = missingAvatarCache.keys().next().value;
    if (oldest !== undefined) missingAvatarCache.delete(oldest);
  }
  missingAvatarCache.delete(userId);
  missingAvatarCache.set(userId, now + MISSING_AVATAR_CACHE_TTL_MS);
}

export function setAvatarCache(userId: number, record: UserAvatarRecord): void {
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

export function touchAvatarCacheEntry(userId: number, cached: CachedAvatar): void {
  avatarCache.delete(userId);
  avatarCache.set(userId, cached);
}

export function evictExpiredAvatarCache(userId: number, cached: CachedAvatar): void {
  avatarCacheBytes -= cached.byteSize;
  avatarCache.delete(userId);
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

export function invalidateLeaderboardCacheForScore(params: {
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

export function patchLeaderboardGrandmaster(userId: number, isGrandmaster: boolean): void {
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
  const keysToCheck = [makeGhostKey(gameMode)];
  if (carSpec) {
    keysToCheck.push(makeGhostKey(gameMode, carSpec));
  }
  for (const key of keysToCheck) {
    const cached = ghostCache.get(key);
    if (!cached) continue;
    if (newScore === undefined || newScore >= cached.score || !cached.ghost) {
      ghostCache.delete(key);
    }
  }
}

export function invalidateUserProgress(userId: number, options?: { username?: string }): void {
  invalidateAvatarCache(userId);
  for (const [key, cached] of leaderboardCache.entries()) {
    if (cached.entries.some((entry) => entry.userId === userId)) {
      leaderboardCache.delete(key);
    }
  }
  if (options?.username) {
    for (const [key, cached] of ghostCache.entries()) {
      if (cached.ghost?.username === options.username) {
        ghostCache.delete(key);
      }
    }
  }
}
