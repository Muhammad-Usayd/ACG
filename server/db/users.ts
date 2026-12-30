import type { InStatement } from '@libsql/client';
import { CarCustomization, STARTER_CAR_IDS } from '../../src/game/vehicles.ts';
import {
  CloudGarageState,
  EMPTY_MODE_BEST_SCORES,
  MissionProgressView,
  ModeBestScores,
  SoloGameMode,
  VALID_GAME_MODES,
  sanitizeGarageState,
} from '../../src/game/progression.ts';
import type { UserSettings } from '../../src/game/types.ts';
import {
  ConsumeRunNonceResult,
  DbUser,
  USER_SELECT_COLS,
  VerifiedMultiplayerRunRow,
  extractModeBestScores,
  extractMissionsView,
  getDbClient,
  mapUserRow,
  sanitizeUserSettings,
} from './client.ts';
import {
  UserAvatarRecord,
  avatarCache,
  evictExpiredAvatarCache,
  formatPublicAvatar,
  invalidateGhostCache,
  invalidateLeaderboardCache,
  makeAvatarEtag,
  missingAvatarCache,
  setAvatarCache,
  setMissingAvatarCache,
  touchAvatarCacheEntry,
} from './cache.ts';

export async function getUserAvatarRecord(userId: number): Promise<UserAvatarRecord> {
  const now = Date.now();
  const cached = avatarCache.get(userId);
  if (cached && cached.expiresAt > now) {
    touchAvatarCacheEntry(userId, cached);
    return cached.record;
  }
  if (cached) {
    evictExpiredAvatarCache(userId, cached);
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

  const res = await getDbClient().execute({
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

export async function batchGetPublicAvatars(userIds: number[]): Promise<Map<number, string | null>> {
  const uniqueIds = Array.from(new Set(userIds));
  const now = Date.now();
  const out = new Map<number, string | null>();
  const missing: number[] = [];

  for (const uid of uniqueIds) {
    const cached = avatarCache.get(uid);
    if (cached && cached.expiresAt > now) {
      touchAvatarCacheEntry(uid, cached);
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
    const res = await getDbClient().execute({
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

export async function findUserByUsernameLower(usernameLower: string): Promise<DbUser | undefined> {
  const result = await getDbClient().execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE username_lower = ? LIMIT 1`,
    args: [usernameLower],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function findUserById(id: number): Promise<DbUser | undefined> {
  const result = await getDbClient().execute({
    sql: `SELECT ${USER_SELECT_COLS} FROM users WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? mapUserRow(row) : undefined;
}

export async function getUserTokenVersion(userId: number): Promise<number | null> {
  const res = await getDbClient().execute({
    sql: 'SELECT token_version FROM users WHERE id = ? LIMIT 1',
    args: [userId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return Math.max(0, Math.floor(Number(row.token_version ?? 0)));
}

export async function incrementTokenVersion(userId: number): Promise<number | null> {
  const res = await getDbClient().execute({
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

  const client = getDbClient();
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
    if (cleanHash && rowHash && rowHash !== cleanHash) {
      return { ok: false, reason: 'payload_mismatch' };
    }
    if (rowScope === scope) {
      return { ok: false, reason: 'duplicate' };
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
  await getDbClient().execute({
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
  await getDbClient().execute({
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
  const res = await getDbClient().execute({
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
  await getDbClient().execute({
    sql: 'DELETE FROM active_solo_runs WHERE user_id = ?',
    args: [userId],
  });
}

export async function getAccountLockoutState(
  accountKey: string
): Promise<{ count: number; lastFailedAt: number; blockedUntil: number } | null> {
  const res = await getDbClient().execute({
    sql: 'SELECT count, last_failed_at, blocked_until FROM account_lockouts WHERE account_key = ? LIMIT 1',
    args: [accountKey],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    count: Math.max(0, Math.floor(Number(row.count ?? 0))),
    lastFailedAt: Number(row.last_failed_at ?? 0),
    blockedUntil: Number(row.blocked_until ?? 0),
  };
}

export async function upsertAccountLockoutState(
  accountKey: string,
  count: number,
  lastFailedAt: number,
  blockedUntil: number
): Promise<void> {
  await getDbClient().execute({
    sql: `INSERT INTO account_lockouts (account_key, count, last_failed_at, blocked_until)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(account_key) DO UPDATE SET
            count = excluded.count,
            last_failed_at = excluded.last_failed_at,
            blocked_until = excluded.blocked_until`,
    args: [accountKey, count, lastFailedAt, blockedUntil],
  });
}

export async function deleteAccountLockoutState(accountKey: string): Promise<void> {
  await getDbClient().execute({
    sql: 'DELETE FROM account_lockouts WHERE account_key = ?',
    args: [accountKey],
  });
}

export async function getRateLimitHit(
  rateKey: string,
  now = Date.now()
): Promise<{ hits: number; resetAt: number } | null> {
  const res = await getDbClient().execute({
    sql: 'SELECT hits, reset_at FROM rate_limit_hits WHERE rate_key = ? LIMIT 1',
    args: [rateKey],
  });
  const row = res.rows[0];
  if (!row) return null;
  const resetAt = Number(row.reset_at ?? 0);
  if (!Number.isFinite(resetAt) || resetAt <= now) {
    return null;
  }
  return {
    hits: Math.max(0, Math.floor(Number(row.hits ?? 0))),
    resetAt,
  };
}

export async function incrementRateLimitHit(
  rateKey: string,
  windowMs: number,
  now = Date.now()
): Promise<{ hits: number; resetAt: number }> {
  const nextResetAt = now + Math.max(1000, windowMs);
  const res = await getDbClient().execute({
    sql: `INSERT INTO rate_limit_hits (rate_key, hits, reset_at)
          VALUES (?, 1, ?)
          ON CONFLICT(rate_key) DO UPDATE SET
            hits = CASE
              WHEN rate_limit_hits.reset_at <= ? THEN 1
              ELSE rate_limit_hits.hits + 1
            END,
            reset_at = CASE
              WHEN rate_limit_hits.reset_at <= ? THEN excluded.reset_at
              ELSE rate_limit_hits.reset_at
            END
          RETURNING hits, reset_at`,
    args: [rateKey, nextResetAt, now, now],
  });
  const row = res.rows[0];
  return {
    hits: Math.max(1, Math.floor(Number(row?.hits ?? 1))),
    resetAt: Number(row?.reset_at ?? nextResetAt),
  };
}

export async function decrementRateLimitHit(rateKey: string, now = Date.now()): Promise<void> {
  await getDbClient().execute({
    sql: `UPDATE rate_limit_hits
          SET hits = MAX(0, hits - 1)
          WHERE rate_key = ? AND reset_at > ?`,
    args: [rateKey, now],
  });
}

export async function resetRateLimitKey(rateKey: string): Promise<void> {
  await getDbClient().execute({
    sql: 'DELETE FROM rate_limit_hits WHERE rate_key = ?',
    args: [rateKey],
  });
}

export interface RoomDirectoryEntry {
  code: string;
  instanceId: string;
  status: string;
  gameMode: SoloGameMode;
  isPublic: boolean;
  playerCount: number;
  maxPlayers: number;
  updatedAt: number;
  expiresAt: number;
}

export async function upsertRoomDirectory(entry: RoomDirectoryEntry): Promise<void> {
  await getDbClient().execute({
    sql: `INSERT INTO room_directory (
            code, instance_id, status, game_mode, is_public, player_count, max_players, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(code) DO UPDATE SET
            instance_id = excluded.instance_id,
            status = excluded.status,
            game_mode = excluded.game_mode,
            is_public = excluded.is_public,
            player_count = excluded.player_count,
            max_players = excluded.max_players,
            updated_at = excluded.updated_at,
            expires_at = excluded.expires_at`,
    args: [
      entry.code,
      entry.instanceId,
      entry.status,
      entry.gameMode,
      entry.isPublic ? 1 : 0,
      entry.playerCount,
      entry.maxPlayers,
      entry.updatedAt,
      entry.expiresAt,
    ],
  });
}

export async function getRoomDirectory(
  code: string,
  now = Date.now()
): Promise<RoomDirectoryEntry | null> {
  const res = await getDbClient().execute({
    sql: `SELECT code, instance_id, status, game_mode, is_public, player_count, max_players, updated_at, expires_at
          FROM room_directory
          WHERE code = ? AND expires_at > ?
          LIMIT 1`,
    args: [code, now],
  });
  const row = res.rows[0];
  if (!row) return null;
  const gm = String(row.game_mode ?? 'classic');
  return {
    code: String(row.code),
    instanceId: String(row.instance_id),
    status: String(row.status),
    gameMode: VALID_GAME_MODES.has(gm as SoloGameMode) ? (gm as SoloGameMode) : 'classic',
    isPublic: Number(row.is_public ?? 0) === 1,
    playerCount: Math.max(0, Math.floor(Number(row.player_count ?? 0))),
    maxPlayers: Math.max(1, Math.floor(Number(row.max_players ?? 4))),
    updatedAt: Number(row.updated_at ?? 0),
    expiresAt: Number(row.expires_at ?? 0),
  };
}

export async function findOpenPublicRoomDirectory(
  gameMode: SoloGameMode,
  now = Date.now()
): Promise<RoomDirectoryEntry | null> {
  const res = await getDbClient().execute({
    sql: `SELECT code, instance_id, status, game_mode, is_public, player_count, max_players, updated_at, expires_at
          FROM room_directory
          WHERE is_public = 1 AND status = 'LOBBY' AND game_mode = ? AND player_count < max_players AND expires_at > ?
          ORDER BY player_count DESC, updated_at DESC
          LIMIT 1`,
    args: [gameMode, now],
  });
  const row = res.rows[0];
  if (!row) return null;
  const gm = String(row.game_mode ?? 'classic');
  return {
    code: String(row.code),
    instanceId: String(row.instance_id),
    status: String(row.status),
    gameMode: VALID_GAME_MODES.has(gm as SoloGameMode) ? (gm as SoloGameMode) : 'classic',
    isPublic: Number(row.is_public ?? 0) === 1,
    playerCount: Math.max(0, Math.floor(Number(row.player_count ?? 0))),
    maxPlayers: Math.max(1, Math.floor(Number(row.max_players ?? 4))),
    updatedAt: Number(row.updated_at ?? 0),
    expiresAt: Number(row.expires_at ?? 0),
  };
}

export async function deleteRoomDirectory(code: string): Promise<void> {
  await getDbClient().execute({
    sql: 'DELETE FROM room_directory WHERE code = ?',
    args: [code],
  });
}

export async function deleteInstanceRooms(instanceId: string): Promise<void> {
  await getDbClient().execute({
    sql: 'DELETE FROM room_directory WHERE instance_id = ?',
    args: [instanceId],
  });
}

export async function upsertVerifiedMultiplayerRun(row: VerifiedMultiplayerRunRow): Promise<void> {
  const matchKey = `${row.matchId}:${row.userId}`;
  await getDbClient().execute({
    sql: `INSERT INTO verified_mp_runs (
            match_key, user_id, room_code, match_id, car_spec, game_mode,
            started_at, score, distance_km, sector, peak_speed_kmh, near_misses, takedowns, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(match_key) DO UPDATE SET
            room_code = excluded.room_code,
            car_spec = excluded.car_spec,
            game_mode = excluded.game_mode,
            started_at = excluded.started_at,
            score = excluded.score,
            distance_km = excluded.distance_km,
            sector = excluded.sector,
            peak_speed_kmh = excluded.peak_speed_kmh,
            near_misses = excluded.near_misses,
            takedowns = excluded.takedowns,
            expires_at = excluded.expires_at`,
    args: [
      matchKey,
      row.userId,
      row.roomCode,
      row.matchId,
      row.carSpec,
      row.gameMode,
      row.raceStartedAt,
      row.score,
      row.distanceKm,
      row.sector,
      row.peakSpeedKmh,
      row.nearMisses,
      row.takedowns,
      row.expiresAt,
    ],
  });
}

export async function getVerifiedMultiplayerRun(
  matchId: string,
  userId: number
): Promise<VerifiedMultiplayerRunRow | null> {
  const matchKey = `${matchId}:${userId}`;
  const res = await getDbClient().execute({
    sql: `SELECT user_id, room_code, match_id, car_spec, game_mode, started_at,
                 score, distance_km, sector, peak_speed_kmh, near_misses, takedowns, expires_at
          FROM verified_mp_runs WHERE match_key = ? LIMIT 1`,
    args: [matchKey],
  });
  const row = res.rows[0];
  if (!row) return null;
  const expiresAt = Number(row.expires_at ?? 0);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return null;
  }
  const gm = String(row.game_mode ?? 'classic');
  return {
    matchId: String(row.match_id),
    roomCode: String(row.room_code),
    userId: Number(row.user_id),
    gameMode: VALID_GAME_MODES.has(gm as SoloGameMode) ? (gm as SoloGameMode) : 'classic',
    carSpec: String(row.car_spec),
    score: Number(row.score ?? 0),
    distanceKm: Number(row.distance_km ?? 0),
    sector: Number(row.sector ?? 1),
    peakSpeedKmh: Number(row.peak_speed_kmh ?? 0),
    nearMisses: Number(row.near_misses ?? 0),
    takedowns: Number(row.takedowns ?? 0),
    raceStartedAt: Number(row.started_at ?? 0),
    expiresAt,
  };
}

export async function createSessionRecord(params: {
  idHash: string;
  userId: number;
  expiresAt: number;
  now?: number;
}): Promise<void> {
  const now = params.now ?? Date.now();
  await getDbClient().execute({
    sql: `INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [params.idHash, params.userId, now, now, params.expiresAt],
  });
}

export async function isSessionHashValid(idHash: string, now = Date.now()): Promise<boolean> {
  if (!idHash) return false;
  const res = await getDbClient().execute({
    sql: 'SELECT 1 FROM sessions WHERE id_hash = ? AND expires_at > ? LIMIT 1',
    args: [idHash, now],
  });
  return res.rows.length > 0;
}

export async function findValidSessionWithUser(
  idHash: string,
  now = Date.now()
): Promise<{ idHash: string; expiresAt: number; lastSeenAt: number; user: DbUser } | undefined> {
  const result = await getDbClient().execute({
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
  await getDbClient().execute({
    sql: 'UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?',
    args: [lastSeenAt, expiresAt, idHash],
  });
}

export async function deleteSessionByHash(idHash: string): Promise<void> {
  await getDbClient().execute({
    sql: 'DELETE FROM sessions WHERE id_hash = ?',
    args: [idHash],
  });
}

export async function deleteUserSessions(userId: number, exceptIdHash?: string): Promise<void> {
  if (exceptIdHash) {
    await getDbClient().execute({
      sql: 'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?',
      args: [userId, exceptIdHash],
    });
  } else {
    await getDbClient().execute({
      sql: 'DELETE FROM sessions WHERE user_id = ?',
      args: [userId],
    });
  }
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

  const client = getDbClient();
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
  avatar?: string | null;
  passwordHash?: string;
}): Promise<DbUser | undefined> {
  const now = Date.now();
  const usernameChanged = params.username !== params.previousUsername;
  const hasAvatarUpdate = params.avatar !== undefined;
  const statements: InStatement[] = [];

  if (params.passwordHash) {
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

  if (hasAvatarUpdate) {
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
  }

  if (usernameChanged) {
    statements.push({
      sql: 'UPDATE scores SET username = ? WHERE user_id = ?',
      args: [params.username, params.userId],
    });
  }

  if (statements.length > 0) {
    await getDbClient().batch(statements, 'write');
  }

  if (hasAvatarUpdate) {
    const nextAvatar = params.avatar ?? null;
    setAvatarCache(params.userId, {
      avatar: nextAvatar,
      updatedAt: nextAvatar ? now : 0,
      etag: makeAvatarEtag(nextAvatar, nextAvatar ? now : 0),
    });
  }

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
  const result = await getDbClient().execute({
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
  const res = await getDbClient().execute({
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
  const res = await getDbClient().execute({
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
  await getDbClient().execute({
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
  await getDbClient().execute({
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
