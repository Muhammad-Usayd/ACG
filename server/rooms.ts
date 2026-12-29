import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CarCustomization,
  CarSpecId,
  VALID_CAR_IDS,
  getCarSpec,
  sanitizeCustomization,
} from '../src/game/vehicles.ts';
import {
  CarUpgrades,
  DEFAULT_CAR_UPGRADES,
  SoloGameMode,
  VALID_GAME_MODES,
  computeUpgradedSpec,
  sanitizeUpgrades,
} from '../src/game/progression.ts';
import {
  buildAllowedOrigins,
  computeAuthoritativeMpMaxScore,
  extractSessionCookie,
  getClientIpFromRequest,
  getCurrentTokenVersion,
  hashSessionId,
  isOriginAllowed,
  signRunToken,
  validateRunMetrics,
  verifyAuthToken,
  verifySessionId,
} from './auth.ts';
import {
  deleteInstanceRooms,
  deleteRoomDirectory,
  extractCloudGarage,
  findOpenPublicRoomDirectory,
  findUserById,
  getRoomDirectory,
  getUserPublicAvatar,
  getVerifiedMultiplayerRun,
  isSessionHashValid,
  recordMultiplayerMatch,
  upsertRoomDirectory,
  upsertVerifiedMultiplayerRun,
} from './db.ts';
import { logWarn } from './logger.ts';
import { recordMpDisconnect, recordMpMatchCompleted } from './metrics.ts';
import { INSTANCE_ID, createRoomBus, type RoomBus } from './roomBus.ts';

export type RoomStatus = 'LOBBY' | 'COUNTDOWN' | 'RACING' | 'FINISHED';

export interface RaceFeedItem {
  id: string;
  text: string;
  tone: 'amber' | 'crimson' | 'emerald' | 'slate';
  at: number;
}

export interface RoomPlayerState {
  userId: number;
  username: string;
  avatar: string | null;
  isFounder: boolean;
  carSpec: CarSpecId;
  customization: CarCustomization;
  upgrades: CarUpgrades;
  ready: boolean;
  connected: boolean;
  xOffset: number;
  distanceKm: number;
  speedKmh: number;
  score: number;
  armor: number;
  maxArmor: number;
  isNitroActive: boolean;
  nearMissCount: number;
  takedowns: number;
  peakSpeedKmh: number;
  sector: number;
  finished: boolean;
  wrecked: boolean;
}

interface SerializedRoomPlayer extends Omit<RoomPlayerState, 'upgrades'> {
  upgrades?: CarUpgrades;
}

interface TelemetryPlayerPayload {
  userId: number;
  username: string;
  carSpec: CarSpecId;
  xOffset: number;
  distanceKm: number;
  speedKmh: number;
  score: number;
  armor: number;
  isNitroActive: boolean;
  finished: boolean;
  wrecked: boolean;
}

interface PlayerFeedThrottle {
  lastTakedownAt: number;
  lastSectorAt: number;
  lastGeneralAt: number;
}

interface Room {
  code: string;
  hostUserId: number;
  status: RoomStatus;
  gameMode: SoloGameMode;
  isPublic: boolean;
  trackSeed: number;
  countdownValue: number;
  countdownTimer: ReturnType<typeof setInterval> | null;
  raceTimeoutTimer: ReturnType<typeof setTimeout> | null;
  quickMatchTimer: ReturnType<typeof setTimeout> | null;
  telemetryTimer: ReturnType<typeof setInterval> | null;
  telemetryDirty: boolean;
  raceStartedAt: number | null;
  matchId: string | null;
  startedPlayerCount: number;
  players: Map<number, RoomPlayerState>;
  sockets: Map<number, WebSocket>;
  remoteUserIds: Set<number>;
  lastTelemetryAt: Map<number, number>;
  feedThrottles: Map<number, PlayerFeedThrottle>;
  feed: RaceFeedItem[];
  lastLeaderUserId: number | null;
  createdAt: number;
  lastActivityAt: number;
  emptySince: number | null;
}

interface SocketMeta {
  userId: number;
  username: string;
  avatar: string | null;
  isFounder: boolean;
  roomCode: string | null;
  authMode: 'session' | 'token';
  sessionIdHash?: string;
  tokenVersion?: number;
  tokenExp?: number;
  lastAuthCheckAt: number;
  connectedAt: number;
}

interface SocketRateState {
  windowStart: number;
  windowCount: number;
  lastTelemetryAt: number;
  violations: number;
  dbWindowStart: number;
  dbWindowCount: number;
  dbViolations: number;
}

interface AuthFailureWindow {
  windowStart: number;
  count: number;
}

interface VerifiedMultiplayerRunRecord {
  matchId: string;
  roomCode: string;
  userId: number;
  gameMode: SoloGameMode;
  carSpec: CarSpecId;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  raceStartedAt: number;
  expiresAt: number;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS_PER_ROOM = 4;
const MIN_PLAYERS_TO_START = 2;
const MAX_ROOMS = 250;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024;
const MAX_WS_CONNECTIONS_PER_IP = 16;
const MAX_WS_CONNECTIONS_PER_USER = 2;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;
const MAX_WS_HARD_BUFFERED_BYTES = 1024 * 1024;
const MAX_SOCKET_QUEUE_DEPTH = 32;
const AUTH_TIMEOUT_MS = 5_000;
const AUTH_RECHECK_INTERVAL_MS = 15_000;
const HEARTBEAT_AUTH_RECHECK_MS = 60_000;
const IP_AUTH_FAIL_WINDOW_MS = 60_000;
const MAX_IP_AUTH_FAILURES_PER_WINDOW = 20;
const TELEMETRY_TICK_MS = 85;
const MIN_TELEMETRY_INTERVAL_MS = 35;
const RATE_WINDOW_MS = 2_000;
const RATE_MAX_MESSAGES_PER_WINDOW = 25;
const RATE_MAX_VIOLATIONS = 15;
const DB_ACTION_RATE_WINDOW_MS = 5_000;
const DB_ACTION_RATE_MAX_MESSAGES = 4;
const DB_ACTION_RATE_MAX_VIOLATIONS = 3;
const DB_ACTION_TYPES = new Set(['room:create', 'room:quick_match', 'room:join', 'room:car']);
const HEARTBEAT_INTERVAL_MS = 25_000;
const LOBBY_IDLE_TTL_MS = 15 * 60 * 1000;
const FINISHED_IDLE_TTL_MS = 5 * 60 * 1000;
const EMPTY_ROOM_GRACE_MS = 60 * 1000;
const VERIFIED_MP_RUN_TTL_MS = 30 * 60 * 1000;
const MAX_VERIFIED_MP_RUNS = 5_000;
const MAX_VERIFIED_MP_RUNS_PER_USER = 5;
const FEED_TAKEDOWN_COOLDOWN_MS = 3_000;
const FEED_SECTOR_COOLDOWN_MS = 3_000;
const FEED_GENERAL_COOLDOWN_MS = 1_000;

const PRIVILEGED_RECHECK_TYPES = new Set([
  'room:create',
  'room:quick_match',
  'room:join',
  'room:car',
  'room:start',
  'room:rematch',
]);

type RemoteRoomCmd =
  | {
      kind: 'join';
      originInstanceId: string;
      userId: number;
      username: string;
      avatar: string | null;
      isFounder: boolean;
      carSpec: CarSpecId;
      customization: CarCustomization;
      upgrades: CarUpgrades;
      isQuickMatch: boolean;
    }
  | {
      kind: 'msg';
      originInstanceId: string;
      userId: number;
      username: string;
      avatar: string | null;
      isFounder: boolean;
      msg: Record<string, unknown>;
    }
  | {
      kind: 'disconnect';
      originInstanceId: string;
      userId: number;
      username: string;
      reason: 'close' | 'leave';
    };

type RemoteRoomEvt =
  | {
      kind: 'broadcast';
      payload: unknown;
      exceptUserId?: number;
      droppable?: boolean;
    }
  | {
      kind: 'direct';
      targetUserId: number;
      payload: unknown;
      droppable?: boolean;
    }
  | {
      kind: 'direct_map';
      byUser: Record<string, unknown>;
      droppable?: boolean;
    }
  | {
      kind: 'kick_remote';
      targetUserId: number;
      payload?: unknown;
    }
  | {
      kind: 'room_closed';
    };

const rooms = new Map<string, Room>();
const socketToMeta = new Map<WebSocket, SocketMeta>();
const ipConnectionCounts = new Map<string, number>();
const ipAuthFailures = new Map<string, AuthFailureWindow>();
const verifiedMultiplayerRuns = new Map<string, VerifiedMultiplayerRunRecord>();
const verifiedRunKeysByUser = new Map<number, string[]>();
const ownedRoomCmdChannels = new Set<string>();
const remoteRoomEvtSubs = new Map<string, Map<number, WebSocket>>();
let roomBus: RoomBus | null = null;
let activeWss: WebSocketServer | null = null;
let activeHeartbeat: ReturnType<typeof setInterval> | null = null;

function getRoomBus(): RoomBus {
  if (!roomBus) {
    roomBus = createRoomBus();
  }
  return roomBus;
}

function cmdChannel(code: string): string {
  return `redline:room:${code}:cmd`;
}

function evtChannel(code: string): string {
  return `redline:room:${code}:evt`;
}

function activeTargetCount(room: Room): number {
  return room.sockets.size + room.remoteUserIds.size;
}

function getRoomDirectoryExpiresAt(room: Room, now = Date.now()): number {
  if (room.status === 'LOBBY') {
    return now + LOBBY_IDLE_TTL_MS + 60_000;
  }
  if (room.status === 'FINISHED') {
    return now + FINISHED_IDLE_TTL_MS + 60_000;
  }
  return now + 10 * 60 * 1000;
}

function syncRoomDirectory(room: Room): void {
  const now = Date.now();
  void upsertRoomDirectory({
    code: room.code,
    instanceId: INSTANCE_ID,
    status: room.status,
    gameMode: room.gameMode,
    isPublic: room.isPublic,
    playerCount: room.players.size,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
    updatedAt: now,
    expiresAt: getRoomDirectoryExpiresAt(room, now),
  }).catch((err) => {
    console.error('Failed to sync room directory:', err);
  });
}

function removeRoomDirectory(code: string): void {
  if (ownedRoomCmdChannels.has(code)) {
    ownedRoomCmdChannels.delete(code);
    void getRoomBus()
      .unsubscribe(cmdChannel(code))
      .catch(() => {});
  }
  void deleteRoomDirectory(code).catch((err) => {
    console.error('Failed to remove room directory entry:', err);
  });
}

function publishRoomEvent(code: string, evt: RemoteRoomEvt): void {
  const bus = getRoomBus();
  if (!bus.isDistributed) return;
  void bus.publish(evtChannel(code), JSON.stringify(evt)).catch((err) => {
    console.error('Failed to publish room event:', err);
  });
}

function resolveGameMode(raw: unknown): SoloGameMode {
  return typeof raw === 'string' && VALID_GAME_MODES.has(raw as SoloGameMode)
    ? (raw as SoloGameMode)
    : 'classic';
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isRequestSecure(req: IncomingMessage): boolean {
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function computeRoomArmor(
  carSpec: CarSpecId,
  upgrades: CarUpgrades,
  gameMode: SoloGameMode
): number {
  if (gameMode === 'hardcore') return 1;
  return computeUpgradedSpec(getCarSpec(carSpec), upgrades).maxArmor;
}

function computeTelemetryMaxSpeedKmh(
  carSpec: CarSpecId,
  upgrades: CarUpgrades,
  gameMode: SoloGameMode,
  sector: number
): number {
  const upgraded = computeUpgradedSpec(getCarSpec(carSpec), upgrades);
  const modeSpeedMult = gameMode === 'blitz' ? 1.15 : 1.0;
  const nitroMult = 1.28 * upgraded.nitroThrustBonus;
  const sectorSpeedBonus = Math.max(0, Math.min(200, sector - 1)) * 10;
  const theoreticalPeak = (upgraded.maxSpeedKmh * modeSpeedMult + sectorSpeedBonus) * nitroMult;
  return Math.min(2000, Math.ceil(theoreticalPeak * 1.08 + 15));
}

function generateRoomCode(): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function generateMatchId(): string {
  return crypto.randomBytes(12).toString('base64url');
}

function generateTrackSeed(): number {
  return crypto.randomInt(1, 1_000_001);
}

function closeSocketSafely(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
}

function recordIpAuthFailure(ip: string, now = Date.now()): void {
  const entry = ipAuthFailures.get(ip);
  if (!entry || now - entry.windowStart >= IP_AUTH_FAIL_WINDOW_MS) {
    ipAuthFailures.set(ip, { windowStart: now, count: 1 });
    return;
  }
  entry.count += 1;
}

function isIpAuthThrottled(ip: string, now = Date.now()): boolean {
  const entry = ipAuthFailures.get(ip);
  if (!entry) return false;
  if (now - entry.windowStart >= IP_AUTH_FAIL_WINDOW_MS) {
    ipAuthFailures.delete(ip);
    return false;
  }
  return entry.count >= MAX_IP_AUTH_FAILURES_PER_WINDOW;
}

function deleteVerifiedRunKey(key: string): void {
  const existing = verifiedMultiplayerRuns.get(key);
  if (!existing) return;
  verifiedMultiplayerRuns.delete(key);
  const userKeys = verifiedRunKeysByUser.get(existing.userId);
  if (userKeys) {
    const next = userKeys.filter((k) => k !== key);
    if (next.length === 0) verifiedRunKeysByUser.delete(existing.userId);
    else verifiedRunKeysByUser.set(existing.userId, next);
  }
}

function pruneVerifiedMultiplayerRuns(now = Date.now()): void {
  for (const [key, entry] of verifiedMultiplayerRuns.entries()) {
    if (entry.expiresAt <= now) {
      deleteVerifiedRunKey(key);
    }
  }
  while (verifiedMultiplayerRuns.size > MAX_VERIFIED_MP_RUNS) {
    const oldestKey = verifiedMultiplayerRuns.keys().next().value;
    if (oldestKey === undefined) break;
    deleteVerifiedRunKey(oldestKey);
  }
}

function recordVerifiedMultiplayerRun(room: Room, player: RoomPlayerState): void {
  if (!room.matchId || room.startedPlayerCount < MIN_PLAYERS_TO_START) return;
  const now = Date.now();
  const key = `${room.matchId}:${player.userId}`;
  const raceStartedAt = room.raceStartedAt ?? now;

  if (verifiedMultiplayerRuns.has(key)) {
    deleteVerifiedRunKey(key);
  }

  // Enforce per-user cap so one player cannot evict other players' runs.
  const userKeys = verifiedRunKeysByUser.get(player.userId) ?? [];
  while (userKeys.length >= MAX_VERIFIED_MP_RUNS_PER_USER) {
    const evictKey = userKeys.shift();
    if (evictKey) verifiedMultiplayerRuns.delete(evictKey);
  }

  const record: VerifiedMultiplayerRunRecord = {
    matchId: room.matchId,
    roomCode: room.code,
    userId: player.userId,
    gameMode: room.gameMode,
    carSpec: player.carSpec,
    score: Math.round(player.score),
    distanceKm: Number(player.distanceKm.toFixed(2)),
    sector: Math.max(1, Math.round(player.sector)),
    peakSpeedKmh: Math.round(player.peakSpeedKmh),
    nearMisses: Math.max(0, Math.round(player.nearMissCount)),
    takedowns: Math.max(0, Math.round(player.takedowns)),
    raceStartedAt,
    expiresAt: now + VERIFIED_MP_RUN_TTL_MS,
  };
  verifiedMultiplayerRuns.set(key, record);

  userKeys.push(key);
  verifiedRunKeysByUser.set(player.userId, userKeys);

  if (verifiedMultiplayerRuns.size > MAX_VERIFIED_MP_RUNS) {
    pruneVerifiedMultiplayerRuns(now);
  }

  void upsertVerifiedMultiplayerRun(record).catch((err) => {
    console.error('Failed to persist verified multiplayer run:', err);
  });
}

export async function verifyMultiplayerRun(params: {
  userId: number;
  roomCode: string | undefined;
  matchId?: string | undefined;
  carSpec: string;
  gameMode: SoloGameMode;
  startedAt?: number;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const cleanRoom = typeof params.roomCode === 'string' ? params.roomCode.trim().toUpperCase() : '';
  const cleanMatchId = typeof params.matchId === 'string' ? params.matchId.trim() : '';
  if (!cleanRoom || !cleanMatchId) {
    return { ok: false, error: 'Missing multiplayer match verification.' };
  }

  const now = Date.now();
  const key = `${cleanMatchId}:${params.userId}`;
  let matched = verifiedMultiplayerRuns.get(key);
  if (matched && matched.expiresAt <= now) {
    deleteVerifiedRunKey(key);
    matched = undefined;
  }

  if (!matched) {
    const persisted = await getVerifiedMultiplayerRun(cleanMatchId, params.userId);
    if (persisted && persisted.expiresAt > now && VALID_CAR_IDS.has(persisted.carSpec)) {
      matched = {
        ...persisted,
        carSpec: persisted.carSpec as CarSpecId,
      };
      verifiedMultiplayerRuns.set(key, matched);
      const userKeys = verifiedRunKeysByUser.get(params.userId) ?? [];
      if (!userKeys.includes(key)) {
        userKeys.push(key);
        verifiedRunKeysByUser.set(params.userId, userKeys);
      }
      if (verifiedMultiplayerRuns.size > MAX_VERIFIED_MP_RUNS) {
        pruneVerifiedMultiplayerRuns(now);
      }
    }
  }

  if (!matched || matched.expiresAt <= now) {
    return { ok: false, error: 'No verified multiplayer race finish found for this match.' };
  }

  if (matched.roomCode !== cleanRoom) {
    return { ok: false, error: 'Multiplayer room code does not match match record.' };
  }

  if (
    typeof params.startedAt === 'number' &&
    Number.isFinite(params.startedAt) &&
    Math.abs(matched.raceStartedAt - params.startedAt) > 15_000
  ) {
    return { ok: false, error: 'Multiplayer match timestamp does not match room record.' };
  }

  if (matched.gameMode !== params.gameMode || matched.carSpec !== params.carSpec) {
    return { ok: false, error: 'Multiplayer run vehicle or mode does not match room record.' };
  }

  if (
    params.score > matched.score ||
    params.distanceKm > matched.distanceKm + 0.01 ||
    params.sector > matched.sector ||
    params.peakSpeedKmh > matched.peakSpeedKmh ||
    params.nearMisses > matched.nearMisses ||
    params.takedowns > matched.takedowns
  ) {
    return { ok: false, error: 'Submitted multiplayer stats exceed verified room telemetry.' };
  }

  return { ok: true };
}

function serializeRoom(room: Room, viewerUserId?: number) {
  const players: SerializedRoomPlayer[] = [];
  for (const p of room.players.values()) {
    if (viewerUserId !== undefined && p.userId === viewerUserId) {
      players.push({ ...p });
    } else {
      const { upgrades: _redacted, ...publicPlayer } = p;
      players.push(publicPlayer);
    }
  }
  return {
    code: room.code,
    hostUserId: room.hostUserId,
    status: room.status,
    gameMode: room.gameMode,
    isPublic: room.isPublic,
    trackSeed: room.trackSeed,
    countdownValue: room.countdownValue,
    players,
    feed: room.feed.slice(-8),
  };
}

function serializeTelemetryPlayers(room: Room): TelemetryPlayerPayload[] {
  const out: TelemetryPlayerPayload[] = [];
  for (const p of room.players.values()) {
    out.push({
      userId: p.userId,
      username: p.username,
      carSpec: p.carSpec,
      xOffset: p.xOffset,
      distanceKm: p.distanceKm,
      speedKmh: p.speedKmh,
      score: p.score,
      armor: p.armor,
      isNitroActive: p.isNitroActive,
      finished: p.finished,
      wrecked: p.wrecked,
    });
  }
  return out;
}

function sendJson(ws: WebSocket, payload: unknown, droppable = false): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_WS_HARD_BUFFERED_BYTES) {
    closeSocketSafely(ws, 1008, 'Client too slow');
    return;
  }
  if (droppable && ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
    return;
  }
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore send failure on closing socket
  }
}

function deliverToRoomUser(
  room: Room,
  userId: number,
  payload: unknown,
  droppable = false
): void {
  const sock = room.sockets.get(userId);
  if (sock) {
    sendJson(sock, payload, droppable);
    return;
  }
  if (room.remoteUserIds.has(userId) && getRoomBus().isDistributed) {
    publishRoomEvent(room.code, {
      kind: 'direct',
      targetUserId: userId,
      payload,
      droppable,
    });
  }
}

function broadcastRoom(
  room: Room,
  payload: unknown,
  exceptUserId?: number,
  droppable = false
): void {
  if (room.sockets.size > 0) {
    const serialized = JSON.stringify(payload);
    for (const [uid, sock] of room.sockets.entries()) {
      if (exceptUserId !== undefined && uid === exceptUserId) continue;
      if (sock.readyState !== WebSocket.OPEN) continue;
      if (sock.bufferedAmount > MAX_WS_HARD_BUFFERED_BYTES) {
        closeSocketSafely(sock, 1008, 'Client too slow');
        continue;
      }
      if (droppable && sock.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        continue;
      }
      try {
        sock.send(serialized);
      } catch {
        // ignore send failure on closing socket
      }
    }
  }
  if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
    publishRoomEvent(room.code, {
      kind: 'broadcast',
      payload,
      exceptUserId,
      droppable,
    });
  }
}

function broadcastRoomUpdate(room: Room): void {
  for (const [uid, sock] of room.sockets.entries()) {
    sendJson(sock, { type: 'room:update', room: serializeRoom(room, uid) });
  }
  if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
    const byUser: Record<string, unknown> = {};
    for (const uid of room.remoteUserIds) {
      byUser[String(uid)] = { type: 'room:update', room: serializeRoom(room, uid) };
    }
    publishRoomEvent(room.code, {
      kind: 'direct_map',
      byUser,
      droppable: false,
    });
  }
}

function canEmitPlayerFeed(
  room: Room,
  userId: number,
  kind: 'takedown' | 'sector' | 'general',
  now = Date.now()
): boolean {
  let state = room.feedThrottles.get(userId);
  if (!state) {
    state = { lastTakedownAt: 0, lastSectorAt: 0, lastGeneralAt: 0 };
    room.feedThrottles.set(userId, state);
  }
  if (kind === 'takedown') {
    if (now - state.lastTakedownAt < FEED_TAKEDOWN_COOLDOWN_MS) return false;
    state.lastTakedownAt = now;
    return true;
  }
  if (kind === 'sector') {
    if (now - state.lastSectorAt < FEED_SECTOR_COOLDOWN_MS) return false;
    state.lastSectorAt = now;
    return true;
  }
  if (now - state.lastGeneralAt < FEED_GENERAL_COOLDOWN_MS) return false;
  state.lastGeneralAt = now;
  return true;
}

function pushFeedItem(
  room: Room,
  text: string,
  tone: RaceFeedItem['tone'] = 'slate',
  broadcastNow = true
): void {
  const item: RaceFeedItem = {
    id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    text,
    tone,
    at: Date.now(),
  };
  room.feed.push(item);
  if (room.feed.length > 10) {
    room.feed = room.feed.slice(-10);
  }
  if (broadcastNow) {
    broadcastRoom(room, { type: 'room:feed', item, feed: room.feed.slice(-8) }, undefined, true);
  }
}

function stopTelemetryTimer(room: Room): void {
  if (room.telemetryTimer) {
    clearInterval(room.telemetryTimer);
    room.telemetryTimer = null;
  }
  room.telemetryDirty = false;
}

function startTelemetryTimer(room: Room): void {
  stopTelemetryTimer(room);
  room.telemetryTimer = setInterval(() => {
    if (room.status !== 'RACING') {
      stopTelemetryTimer(room);
      return;
    }
    if (!room.telemetryDirty || activeTargetCount(room) < 2) {
      return;
    }
    room.telemetryDirty = false;
    broadcastRoom(
      room,
      {
        type: 'room:telemetry',
        players: serializeTelemetryPlayers(room),
      },
      undefined,
      true
    );
  }, TELEMETRY_TICK_MS);
}

function cleanupRoomTimers(room: Room): void {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  if (room.raceTimeoutTimer) {
    clearTimeout(room.raceTimeoutTimer);
    room.raceTimeoutTimer = null;
  }
  if (room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }
  stopTelemetryTimer(room);
}

function evictLocalSocketFromRoom(room: Room, userId: number, reason: string): void {
  const prevWs = room.sockets.get(userId);
  if (!prevWs) return;
  room.sockets.delete(userId);
  const prevMeta = socketToMeta.get(prevWs);
  if (prevMeta && prevMeta.roomCode === room.code) {
    prevMeta.roomCode = null;
  }
  closeSocketSafely(prevWs, 4002, reason);
}

function detachAndCloseReplacedRoomSocket(room: Room, userId: number, nextWs: WebSocket): void {
  const prevWs = room.sockets.get(userId);
  if (!prevWs || prevWs === nextWs) return;
  room.sockets.delete(userId);
  const prevMeta = socketToMeta.get(prevWs);
  if (prevMeta && prevMeta.roomCode === room.code) {
    prevMeta.roomCode = null;
  }
  closeSocketSafely(prevWs, 4002, 'Replaced by a newer connection');
}

function sweepStaleRooms(now = Date.now()): void {
  pruneVerifiedMultiplayerRuns(now);

  for (const [ip, entry] of ipAuthFailures.entries()) {
    if (now - entry.windowStart >= IP_AUTH_FAIL_WINDOW_MS) {
      ipAuthFailures.delete(ip);
    }
  }

  for (const [code, room] of rooms.entries()) {
    const emptyExpired =
      activeTargetCount(room) === 0 &&
      room.emptySince !== null &&
      now - room.emptySince >= EMPTY_ROOM_GRACE_MS;
    const lobbyExpired =
      room.status === 'LOBBY' && now - room.lastActivityAt >= LOBBY_IDLE_TTL_MS;
    const finishedExpired =
      room.status === 'FINISHED' && now - room.lastActivityAt >= FINISHED_IDLE_TTL_MS;

    if (emptyExpired || lobbyExpired || finishedExpired) {
      if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
        publishRoomEvent(code, { kind: 'room_closed' });
      }
      cleanupRoomTimers(room);
      rooms.delete(code);
      removeRoomDirectory(code);
      for (const sock of room.sockets.values()) {
        const meta = socketToMeta.get(sock);
        if (meta && meta.roomCode === code) {
          meta.roomCode = null;
        }
      }
    }
  }
}

async function verifySocketStillAuthorized(
  ws: WebSocket,
  meta: SocketMeta,
  now = Date.now()
): Promise<boolean> {
  if (meta.authMode === 'token') {
    if (typeof meta.tokenExp === 'number' && now >= meta.tokenExp) {
      closeSocketSafely(ws, 4001, 'Session expired');
      return false;
    }
    const currentVersion = await getCurrentTokenVersion(meta.userId);
    if (currentVersion === null || currentVersion !== meta.tokenVersion) {
      closeSocketSafely(ws, 4001, 'Session invalidated');
      return false;
    }
  } else {
    if (!meta.sessionIdHash || !(await isSessionHashValid(meta.sessionIdHash, now))) {
      closeSocketSafely(ws, 4001, 'Session signed out');
      return false;
    }
  }
  meta.lastAuthCheckAt = now;
  return true;
}

async function resolveAuthoritativeLoadout(
  userId: number,
  requestedCar: unknown,
  requestedCustomization: unknown
): Promise<
  | {
      ok: true;
      carSpec: CarSpecId;
      customization: CarCustomization;
      upgrades: CarUpgrades;
      isFounder: boolean;
    }
  | { ok: false; error: string }
> {
  const dbUser = await findUserById(userId);
  if (!dbUser) {
    return { ok: false, error: 'Account not found.' };
  }

  const garage = extractCloudGarage(dbUser);
  const unlockedSet = new Set(garage.unlockedCars);

  let carSpec: CarSpecId;
  if (typeof requestedCar === 'string' && VALID_CAR_IDS.has(requestedCar)) {
    if (!unlockedSet.has(requestedCar)) {
      return { ok: false, error: 'You do not own that vehicle yet.' };
    }
    carSpec = requestedCar;
  } else {
    carSpec = unlockedSet.has(garage.selectedCar) ? garage.selectedCar : 'apex';
  }

  const spec = getCarSpec(carSpec);
  const fallbackCustom = garage.customizations[carSpec] ?? spec.defaultCustomization;
  const customization = sanitizeCustomization(
    requestedCustomization as Partial<CarCustomization> | undefined,
    fallbackCustom
  );
  // Always load upgrades from the database.
  const upgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

  return {
    ok: true,
    carSpec,
    customization,
    upgrades,
    isFounder: Boolean(dbUser.is_founder),
  };
}

export function buildRaceStartPayload(
  room: ReturnType<typeof serializeRoom>,
  matchId: string,
  issued: ReturnType<typeof signRunToken> | undefined
): {
  type: 'room:race_start';
  room: ReturnType<typeof serializeRoom>;
  matchId: string;
  runToken: string | undefined;
} {
  return {
    type: 'room:race_start',
    room,
    matchId,
    runToken: issued?.runToken,
  };
}

function startRoomCountdown(room: Room): { ok: true } | { ok: false; error: string } {
  if (room.status !== 'LOBBY') {
    return { ok: false, error: 'Race is already starting or underway.' };
  }
  if (room.players.size < MIN_PLAYERS_TO_START) {
    return { ok: false, error: 'At least 2 drivers are required to start a multiplayer race.' };
  }

  cleanupRoomTimers(room);
  room.status = 'COUNTDOWN';
  room.trackSeed = generateTrackSeed();
  room.countdownValue = 3;
  room.raceStartedAt = null;
  room.matchId = generateMatchId();
  room.startedPlayerCount = room.players.size;
  room.lastLeaderUserId = null;
  room.feedThrottles.clear();
  room.lastActivityAt = Date.now();

  const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
  let slot = 0;
  for (const p of room.players.values()) {
    const maxArmor = computeRoomArmor(p.carSpec, p.upgrades, room.gameMode);
    p.xOffset = laneOffsets[slot % laneOffsets.length];
    p.distanceKm = 0;
    p.speedKmh = 0;
    p.score = 0;
    p.maxArmor = maxArmor;
    p.armor = maxArmor;
    p.isNitroActive = false;
    p.nearMissCount = 0;
    p.takedowns = 0;
    p.peakSpeedKmh = 0;
    p.sector = 1;
    p.finished = false;
    p.wrecked = false;
    slot += 1;
  }

  pushFeedItem(room, `Race launching (${room.gameMode.toUpperCase()})`, 'amber', false);
  broadcastRoomUpdate(room);
  syncRoomDirectory(room);

  room.countdownTimer = setInterval(() => {
    room.countdownValue -= 1;
    room.lastActivityAt = Date.now();
    if (room.countdownValue <= 0) {
      if (room.countdownTimer) {
        clearInterval(room.countdownTimer);
        room.countdownTimer = null;
      }
      if (room.players.size < MIN_PLAYERS_TO_START) {
        room.status = 'LOBBY';
        room.matchId = null;
        room.startedPlayerCount = 0;
        room.countdownValue = 0;
        pushFeedItem(room, 'Not enough drivers to launch race.', 'crimson', false);
        broadcastRoomUpdate(room);
        syncRoomDirectory(room);
        return;
      }

      room.status = 'RACING';
      room.countdownValue = 0;
      room.raceStartedAt = Date.now();
      room.startedPlayerCount = room.players.size;
      const matchId = room.matchId ?? generateMatchId();
      room.matchId = matchId;
      syncRoomDirectory(room);

      const remotePayloads: Record<string, unknown> = {};
      for (const player of room.players.values()) {
        const issued = signRunToken({
          userId: player.userId,
          carSpec: player.carSpec,
          gameMode: room.gameMode,
          upgrades: player.upgrades,
          isMultiplayer: true,
          roomCode: room.code,
          matchId,
        });
        const payload = buildRaceStartPayload(serializeRoom(room, player.userId), matchId, issued);
        const sock = room.sockets.get(player.userId);
        if (sock) {
          sendJson(sock, payload);
        } else if (room.remoteUserIds.has(player.userId)) {
          remotePayloads[String(player.userId)] = payload;
        }
      }
      if (Object.keys(remotePayloads).length > 0 && getRoomBus().isDistributed) {
        publishRoomEvent(room.code, {
          kind: 'direct_map',
          byUser: remotePayloads,
          droppable: false,
        });
      }

      startTelemetryTimer(room);

      room.raceTimeoutTimer = setTimeout(() => {
        finishRace(room);
      }, 5 * 60 * 1000);
    } else {
      for (const [uid, sock] of room.sockets.entries()) {
        sendJson(sock, {
          type: 'room:countdown',
          countdownValue: room.countdownValue,
          room: serializeRoom(room, uid),
        });
      }
      if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
        const byUser: Record<string, unknown> = {};
        for (const uid of room.remoteUserIds) {
          byUser[String(uid)] = {
            type: 'room:countdown',
            countdownValue: room.countdownValue,
            room: serializeRoom(room, uid),
          };
        }
        publishRoomEvent(room.code, {
          kind: 'direct_map',
          byUser,
          droppable: false,
        });
      }
    }
  }, 1000);

  return { ok: true };
}

function scheduleQuickMatchAutoStart(room: Room): void {
  if (!room.isPublic || room.status !== 'LOBBY' || room.players.size < MIN_PLAYERS_TO_START) return;
  if (room.quickMatchTimer) return;
  pushFeedItem(room, 'Grid matched! Launching in 5s...', 'emerald', true);
  room.quickMatchTimer = setTimeout(() => {
    room.quickMatchTimer = null;
    if (room.status === 'LOBBY' && room.players.size >= MIN_PLAYERS_TO_START) {
      startRoomCountdown(room);
    }
  }, 5000);
}

function unsubscribeRemoteRoomIfEmpty(code: string): void {
  const subs = remoteRoomEvtSubs.get(code);
  if (!subs || subs.size === 0) {
    remoteRoomEvtSubs.delete(code);
    void getRoomBus()
      .unsubscribe(evtChannel(code))
      .catch(() => {});
  }
}

function detachRemoteSocketMembership(
  ws: WebSocket,
  meta: SocketMeta,
  reason: 'close' | 'leave'
): void {
  const code = meta.roomCode;
  if (!code) return;
  meta.roomCode = null;
  const subs = remoteRoomEvtSubs.get(code);
  if (subs?.get(meta.userId) === ws) {
    subs.delete(meta.userId);
    unsubscribeRemoteRoomIfEmpty(code);
  }
  const bus = getRoomBus();
  if (bus.isDistributed) {
    const cmd: RemoteRoomCmd = {
      kind: 'disconnect',
      originInstanceId: INSTANCE_ID,
      userId: meta.userId,
      username: meta.username,
      reason,
    };
    void bus.publish(cmdChannel(code), JSON.stringify(cmd)).catch(() => {});
  }
}

function handleOwnedPlayerDisconnect(room: Room, userId: number, username: string): void {
  room.lastActivityAt = Date.now();

  if (room.status === 'RACING') {
    const player = room.players.get(userId);
    if (player) {
      if (!player.finished && room.startedPlayerCount >= MIN_PLAYERS_TO_START) {
        recordMpDisconnect();
        logWarn('mp_racer_disconnected', {
          roomCode: room.code,
          matchId: room.matchId,
          userId,
        });
      }
      player.connected = false;
    }
    if (room.lastLeaderUserId === userId) {
      room.lastLeaderUserId = null;
    }
    if (activeTargetCount(room) === 0) {
      room.emptySince = Date.now();
    }
    checkAllFinished(room);
    syncRoomDirectory(room);
    return;
  }

  room.players.delete(userId);
  room.feedThrottles.delete(userId);
  room.lastTelemetryAt.delete(userId);
  if (room.lastLeaderUserId === userId) {
    room.lastLeaderUserId = null;
  }

  if (room.players.size === 0) {
    if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
      publishRoomEvent(room.code, { kind: 'room_closed' });
    }
    cleanupRoomTimers(room);
    rooms.delete(room.code);
    removeRoomDirectory(room.code);
    return;
  }

  if (activeTargetCount(room) === 0) {
    room.emptySince = Date.now();
  }

  if (room.players.size < MIN_PLAYERS_TO_START && room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }

  if (room.hostUserId === userId) {
    const nextPlayer = room.players.values().next().value;
    if (nextPlayer) {
      room.hostUserId = nextPlayer.userId;
    }
  }

  pushFeedItem(room, `@${username} left the room`, 'slate', false);
  broadcastRoomUpdate(room);
  syncRoomDirectory(room);
}

function handleOwnedPlayerLeave(room: Room, userId: number, username: string): void {
  room.players.delete(userId);
  room.feedThrottles.delete(userId);
  room.lastTelemetryAt.delete(userId);
  if (room.lastLeaderUserId === userId) {
    room.lastLeaderUserId = null;
  }
  room.lastActivityAt = Date.now();

  if (room.players.size === 0) {
    if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
      publishRoomEvent(room.code, { kind: 'room_closed' });
    }
    cleanupRoomTimers(room);
    rooms.delete(room.code);
    removeRoomDirectory(room.code);
    return;
  }

  if (activeTargetCount(room) === 0) {
    room.emptySince = Date.now();
  }

  if (room.players.size < MIN_PLAYERS_TO_START && room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }

  if (room.hostUserId === userId) {
    const nextPlayer = room.players.values().next().value;
    if (nextPlayer) {
      room.hostUserId = nextPlayer.userId;
    }
  }

  pushFeedItem(room, `@${username} left the room`, 'slate', false);

  if (room.status === 'RACING') {
    checkAllFinished(room);
  }

  broadcastRoomUpdate(room);
  syncRoomDirectory(room);
}

function detachUserFromOtherRooms(userId: number, exceptCode: string | null): void {
  for (const [sock, meta] of Array.from(socketToMeta.entries())) {
    if (meta.userId !== userId) continue;
    if (meta.roomCode && meta.roomCode !== exceptCode) {
      leaveCurrentRoom(sock);
    }
  }
}

function detachSocketFromRoom(ws: WebSocket): void {
  const meta = socketToMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  if (!room) {
    if (remoteRoomEvtSubs.get(meta.roomCode)?.has(meta.userId)) {
      detachRemoteSocketMembership(ws, meta, 'close');
    } else {
      meta.roomCode = null;
    }
    return;
  }

  meta.roomCode = null;
  if (room.sockets.get(meta.userId) === ws) {
    room.sockets.delete(meta.userId);
  }
  handleOwnedPlayerDisconnect(room, meta.userId, meta.username);
}

function leaveCurrentRoom(ws: WebSocket): void {
  const meta = socketToMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  if (!room) {
    if (remoteRoomEvtSubs.get(meta.roomCode)?.has(meta.userId)) {
      detachRemoteSocketMembership(ws, meta, 'leave');
    } else {
      meta.roomCode = null;
    }
    return;
  }

  meta.roomCode = null;
  if (room.sockets.get(meta.userId) === ws) {
    room.sockets.delete(meta.userId);
  }
  handleOwnedPlayerLeave(room, meta.userId, meta.username);
}

function finishRace(room: Room): void {
  if (room.status === 'FINISHED') return;
  cleanupRoomTimers(room);
  room.status = 'FINISHED';
  room.lastActivityAt = Date.now();

  const isMultiPlayerMatch = room.startedPlayerCount >= MIN_PLAYERS_TO_START;
  for (const player of room.players.values()) {
    if (!player.finished) {
      player.finished = true;
    }
    if (isMultiPlayerMatch) {
      recordVerifiedMultiplayerRun(room, player);
    }
  }

  const standings = Array.from(room.players.values())
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.distanceKm - a.distanceKm;
    })
    .map((p, idx) => ({
      rank: idx + 1,
      userId: p.userId,
      username: p.username,
      isFounder: p.isFounder,
      carSpec: p.carSpec,
      score: Math.round(p.score),
      distanceKm: Number(p.distanceKm.toFixed(2)),
      peakSpeedKmh: Math.round(p.peakSpeedKmh),
      nearMissCount: p.nearMissCount,
      takedowns: p.takedowns,
      sector: p.sector,
      wrecked: p.wrecked,
    }));

  if (standings.length >= MIN_PLAYERS_TO_START && isMultiPlayerMatch) {
    recordMpMatchCompleted();
    pushFeedItem(room, `@${standings[0].username} wins P1!`, 'amber', false);
    void recordMultiplayerMatch({
      roomCode: room.code,
      gameMode: room.gameMode,
      trackSeed: room.trackSeed,
      isPublic: room.isPublic,
      standings,
    }).catch((err) => {
      console.error('Failed to persist multiplayer match:', err);
    });
  }

  for (const [uid, sock] of room.sockets.entries()) {
    sendJson(sock, {
      type: 'room:finished',
      room: serializeRoom(room, uid),
      standings,
    });
  }
  if (room.remoteUserIds.size > 0 && getRoomBus().isDistributed) {
    const byUser: Record<string, unknown> = {};
    for (const uid of room.remoteUserIds) {
      byUser[String(uid)] = {
        type: 'room:finished',
        room: serializeRoom(room, uid),
        standings,
      };
    }
    publishRoomEvent(room.code, {
      kind: 'direct_map',
      byUser,
      droppable: false,
    });
  }
  syncRoomDirectory(room);
}

function checkAllFinished(room: Room): void {
  if (room.status !== 'RACING') return;
  const players = Array.from(room.players.values());
  if (players.length > 0 && players.every((p) => p.finished || !p.connected)) {
    finishRace(room);
  }
}

export function roomExists(code: string): {
  exists: boolean;
  status?: RoomStatus;
  playerCount?: number;
} {
  const normalized = code.trim().toUpperCase();
  const room = rooms.get(normalized);
  if (!room) return { exists: false };
  return {
    exists: true,
    status: room.status,
    playerCount: room.players.size,
  };
}

export async function roomExistsShared(code: string): Promise<{
  exists: boolean;
  status?: RoomStatus;
  playerCount?: number;
}> {
  const local = roomExists(code);
  if (local.exists) return local;

  const normalized = code.trim().toUpperCase();
  const dir = await getRoomDirectory(normalized);
  if (!dir) return { exists: false };
  const status: RoomStatus =
    dir.status === 'LOBBY' ||
    dir.status === 'COUNTDOWN' ||
    dir.status === 'RACING' ||
    dir.status === 'FINISHED'
      ? dir.status
      : 'LOBBY';
  return {
    exists: true,
    status,
    playerCount: dir.playerCount,
  };
}

export function updateConnectedUserProfile(
  userId: number,
  updates: { username?: string; avatar?: string | null; isFounder?: boolean }
): void {
  const touchedRooms = new Set<Room>();
  for (const meta of socketToMeta.values()) {
    if (meta.userId !== userId) continue;
    if (typeof updates.username === 'string' && updates.username.trim()) {
      meta.username = updates.username;
    }
    if (updates.avatar !== undefined) {
      meta.avatar = updates.avatar;
    }
    if (typeof updates.isFounder === 'boolean') {
      meta.isFounder = updates.isFounder;
    }
    if (meta.roomCode) {
      const room = rooms.get(meta.roomCode);
      const player = room?.players.get(userId);
      if (room && player) {
        player.username = meta.username;
        player.avatar = meta.avatar;
        player.isFounder = meta.isFounder;
        touchedRooms.add(room);
      }
    }
  }
  for (const room of touchedRooms) {
    broadcastRoomUpdate(room);
  }
}

export function disconnectSessionSockets(sessionIdHash: string): void {
  if (!sessionIdHash) return;
  for (const [sock, meta] of Array.from(socketToMeta.entries())) {
    if (meta.sessionIdHash !== sessionIdHash) continue;
    closeSocketSafely(sock, 4001, 'Session signed out');
    detachSocketFromRoom(sock);
    socketToMeta.delete(sock);
  }
}

export function disconnectUserSockets(userId: number): void {
  for (const [sock, meta] of Array.from(socketToMeta.entries())) {
    if (meta.userId !== userId) continue;
    closeSocketSafely(sock, 4001, 'Session invalidated');
    detachSocketFromRoom(sock);
    socketToMeta.delete(sock);
  }
}

export function closeMultiplayerWebSocket(): void {
  if (activeHeartbeat) {
    clearInterval(activeHeartbeat);
    activeHeartbeat = null;
  }
  for (const room of rooms.values()) {
    if (room.remoteUserIds.size > 0 && roomBus?.isDistributed) {
      publishRoomEvent(room.code, { kind: 'room_closed' });
    }
    cleanupRoomTimers(room);
  }
  rooms.clear();
  ownedRoomCmdChannels.clear();
  remoteRoomEvtSubs.clear();
  socketToMeta.clear();
  ipConnectionCounts.clear();
  ipAuthFailures.clear();
  verifiedMultiplayerRuns.clear();
  verifiedRunKeysByUser.clear();
  if (roomBus) {
    void roomBus.close().catch(() => {});
    roomBus = null;
  }
  void deleteInstanceRooms(INSTANCE_ID).catch(() => {});
  if (activeWss) {
    for (const client of activeWss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    try {
      activeWss.close();
    } catch {
      // ignore
    }
    activeWss = null;
  }
}

async function handleRoomAction(
  room: Room,
  actor: {
    userId: number;
    username: string;
    avatar: string | null;
    isFounder: boolean;
  },
  type: string,
  msg: Record<string, unknown>,
  now: number,
  sendError: (message: string) => void
): Promise<void> {
  if (type === 'room:mode') {
    if (room.hostUserId !== actor.userId || room.status !== 'LOBBY') return;
    const nextMode = resolveGameMode(msg.gameMode);
    if (nextMode !== room.gameMode) {
      room.gameMode = nextMode;
      room.lastActivityAt = Date.now();
      for (const p of room.players.values()) {
        const nextArmor = computeRoomArmor(p.carSpec, p.upgrades, nextMode);
        p.maxArmor = nextArmor;
        p.armor = nextArmor;
      }
      pushFeedItem(room, `Mode switched to ${nextMode.toUpperCase()}`, 'amber', false);
      broadcastRoomUpdate(room);
      syncRoomDirectory(room);
    }
    return;
  }

  if (type === 'room:car') {
    const player = room.players.get(actor.userId);
    if (!player || room.status !== 'LOBBY') return;
    try {
      const loadout = await resolveAuthoritativeLoadout(
        actor.userId,
        msg.carSpec,
        msg.customization
      );
      if (!loadout.ok) {
        sendError(loadout.error);
        return;
      }
      player.isFounder = loadout.isFounder;
      player.carSpec = loadout.carSpec;
      player.customization = loadout.customization;
      player.upgrades = loadout.upgrades;
      const maxArmor = computeRoomArmor(player.carSpec, player.upgrades, room.gameMode);
      player.maxArmor = maxArmor;
      player.armor = maxArmor;
      room.lastActivityAt = Date.now();
      broadcastRoomUpdate(room);
    } catch (err) {
      console.error('Room car update error:', err);
      sendError('Unable to update vehicle right now.');
    }
    return;
  }

  if (type === 'room:ready') {
    const player = room.players.get(actor.userId);
    if (player && room.status === 'LOBBY') {
      player.ready = typeof msg.ready === 'boolean' ? msg.ready : !player.ready;
      room.lastActivityAt = Date.now();
      broadcastRoomUpdate(room);
    }
    return;
  }

  if (type === 'room:start') {
    if (room.hostUserId !== actor.userId) {
      sendError('Only the host can start the race.');
      return;
    }
    if (room.players.size < MIN_PLAYERS_TO_START) {
      sendError('At least 2 drivers are required to start a multiplayer race.');
      return;
    }
    if (!room.isPublic) {
      const unready = Array.from(room.players.values()).filter(
        (p) => p.connected && p.userId !== room.hostUserId && !p.ready
      );
      if (unready.length > 0) {
        sendError('All connected drivers must mark Ready before starting.');
        return;
      }
    }
    const started = startRoomCountdown(room);
    if (started.ok === false) {
      sendError(started.error);
    }
    return;
  }

  if (type === 'room:rematch') {
    if (room.hostUserId !== actor.userId || room.status !== 'FINISHED') return;
    cleanupRoomTimers(room);
    room.status = 'LOBBY';
    room.raceStartedAt = null;
    room.matchId = null;
    room.startedPlayerCount = 0;
    room.lastLeaderUserId = null;
    room.feedThrottles.clear();
    room.lastActivityAt = Date.now();
    for (const p of room.players.values()) {
      p.ready = p.userId === room.hostUserId || room.isPublic;
      p.finished = false;
      p.wrecked = false;
    }
    pushFeedItem(room, 'Returned to lobby for rematch', 'slate', false);
    broadcastRoomUpdate(room);
    syncRoomDirectory(room);
    if (room.isPublic) {
      scheduleQuickMatchAutoStart(room);
    }
    return;
  }

  if (type === 'race:telemetry' && room.status === 'RACING') {
    if (room.raceStartedAt === null) return;
    const player = room.players.get(actor.userId);
    if (!player || player.finished) return;

    const isFinishing = msg.finished === true;
    const lastTel = room.lastTelemetryAt.get(actor.userId) ?? 0;
    if (!isFinishing && now - lastTel < MIN_TELEMETRY_INTERVAL_MS) {
      return;
    }
    room.lastTelemetryAt.set(actor.userId, now);

    const prevTakedowns = player.takedowns;
    const prevSector = player.sector;

    const num = (v: unknown, fallback: number, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

    const nextXOffset = num(msg.xOffset, player.xOffset, -1.0, 1.0);
    const nextArmor = Math.round(num(msg.armor, player.armor, 0, player.maxArmor));
    const nextNitro = Boolean(msg.isNitroActive);

    const candidateDistance = Math.max(
      player.distanceKm,
      num(msg.distanceKm, player.distanceKm, 0, 5000)
    );
    const candidateScore = Math.max(
      player.score,
      Math.floor(num(msg.score, player.score, 0, 50_000_000))
    );
    const candidateNearMiss = Math.max(
      player.nearMissCount,
      Math.round(num(msg.nearMissCount, player.nearMissCount, 0, 100_000))
    );
    const candidateTakedowns = Math.max(
      player.takedowns,
      Math.round(num(msg.takedowns, player.takedowns, 0, 100_000))
    );
    const candidatePeakSpeed = Math.max(
      player.peakSpeedKmh,
      Math.round(num(msg.peakSpeedKmh, player.peakSpeedKmh, 0, 2000))
    );
    const candidateSector = Math.max(
      player.sector,
      Math.round(num(msg.sector, player.sector, 1, 1000))
    );
    const maxLiveSpeed = computeTelemetryMaxSpeedKmh(
      player.carSpec,
      player.upgrades,
      room.gameMode,
      candidateSector
    );
    const candidateSpeed = num(msg.speedKmh, player.speedKmh, 0, maxLiveSpeed);

    const elapsedMs = Math.max(100, now - room.raceStartedAt);
    const metricsCheck = validateRunMetrics({
      carSpec: player.carSpec,
      upgrades: player.upgrades,
      gameMode: room.gameMode,
      isMultiplayer: true,
      elapsedMs,
      score: candidateScore,
      distanceKm: candidateDistance,
      sector: candidateSector,
      peakSpeedKmh: candidatePeakSpeed,
      nearMisses: candidateNearMiss,
      takedowns: candidateTakedowns,
      bossesDefeated: 0,
    });

    if (metricsCheck.ok) {
      const authoritativeMaxScore = computeAuthoritativeMpMaxScore({
        carSpec: player.carSpec,
        upgrades: player.upgrades,
        gameMode: room.gameMode,
        elapsedMs,
        distanceKm: candidateDistance,
        sector: candidateSector,
        nearMisses: candidateNearMiss,
        takedowns: candidateTakedowns,
      });
      const authoritativeScore = Math.max(
        player.score,
        Math.min(candidateScore, authoritativeMaxScore)
      );
      if (candidateScore > authoritativeMaxScore + 500) {
        logWarn('mp_score_clamped', {
          roomCode: room.code,
          matchId: room.matchId,
          userId: actor.userId,
          candidateScore,
          authoritativeMaxScore,
          distanceKm: candidateDistance,
        });
      }

      player.xOffset = nextXOffset;
      player.armor = nextArmor;
      player.isNitroActive = nextNitro;
      player.distanceKm = candidateDistance;
      player.speedKmh = candidateSpeed;
      player.score = authoritativeScore;
      player.nearMissCount = candidateNearMiss;
      player.takedowns = candidateTakedowns;
      player.peakSpeedKmh = candidatePeakSpeed;
      player.sector = candidateSector;
    } else {
      logWarn('mp_telemetry_rejected', {
        roomCode: room.code,
        matchId: room.matchId,
        userId: actor.userId,
        reason: metricsCheck.error,
        isFinishing,
      });
      if (!isFinishing) {
        return;
      }
    }

    room.lastActivityAt = now;
    room.telemetryDirty = true;

    if (isFinishing) {
      player.finished = true;
      player.wrecked = Boolean(msg.wrecked);
      if (room.startedPlayerCount >= MIN_PLAYERS_TO_START) {
        recordVerifiedMultiplayerRun(room, player);
      }
    }

    if (player.takedowns > prevTakedowns && canEmitPlayerFeed(room, player.userId, 'takedown', now)) {
      pushFeedItem(room, `@${player.username} scored a Takedown!`, 'amber', true);
    }
    if (player.sector > prevSector && canEmitPlayerFeed(room, player.userId, 'sector', now)) {
      pushFeedItem(room, `@${player.username} entered Sector ${player.sector}`, 'slate', true);
    }
    if (player.finished) {
      pushFeedItem(
        room,
        player.wrecked
          ? `@${player.username} wrecked out!`
          : `@${player.username} finished (${Math.round(player.score).toLocaleString()})`,
        player.wrecked ? 'crimson' : 'emerald',
        true
      );
      broadcastRoom(room, {
        type: 'room:telemetry',
        players: serializeTelemetryPlayers(room),
      });
      room.telemetryDirty = false;
    }

    if (room.players.size >= MIN_PLAYERS_TO_START) {
      let leader: RoomPlayerState | null = null;
      for (const p of room.players.values()) {
        if (!leader || p.score > leader.score) leader = p;
      }
      if (leader && leader.score > 250 && leader.userId !== room.lastLeaderUserId) {
        if (
          room.lastLeaderUserId !== null &&
          canEmitPlayerFeed(room, leader.userId, 'general', now)
        ) {
          pushFeedItem(room, `@${leader.username} seized P1 lead!`, 'emerald', true);
        }
        room.lastLeaderUserId = leader.userId;
      }
    }

    if (player.finished) {
      checkAllFinished(room);
      syncRoomDirectory(room);
    }
  }
}

function handleOwnedRemoteCommand(code: string, raw: string): void {
  const room = rooms.get(code);
  if (!room) return;
  let cmd: RemoteRoomCmd;
  try {
    cmd = JSON.parse(raw) as RemoteRoomCmd;
  } catch {
    return;
  }
  if (!cmd || cmd.originInstanceId === INSTANCE_ID) return;

  if (cmd.kind === 'join') {
    const existing = room.players.get(cmd.userId);
    if (room.status !== 'LOBBY' && !existing) {
      publishRoomEvent(code, {
        kind: 'kick_remote',
        targetUserId: cmd.userId,
        payload: { type: 'room:error', message: 'That race is already underway.' },
      });
      return;
    }
    if (!existing && room.players.size >= MAX_PLAYERS_PER_ROOM) {
      publishRoomEvent(code, {
        kind: 'kick_remote',
        targetUserId: cmd.userId,
        payload: { type: 'room:error', message: 'Room is full (4/4 players).' },
      });
      return;
    }

    evictLocalSocketFromRoom(room, cmd.userId, 'Replaced by a newer connection');
    room.remoteUserIds.add(cmd.userId);

    if (existing) {
      existing.connected = true;
      existing.username = cmd.username;
      existing.avatar = cmd.avatar;
      existing.isFounder = cmd.isFounder;
      if (room.status === 'LOBBY') {
        const maxArmor = computeRoomArmor(cmd.carSpec, cmd.upgrades, room.gameMode);
        existing.carSpec = cmd.carSpec;
        existing.customization = cmd.customization;
        existing.upgrades = cmd.upgrades;
        existing.maxArmor = maxArmor;
        existing.armor = maxArmor;
        if (cmd.isQuickMatch) {
          existing.ready = true;
        }
      }
    } else {
      const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
      const slotIdx = room.players.size % laneOffsets.length;
      const maxArmor = computeRoomArmor(cmd.carSpec, cmd.upgrades, room.gameMode);
      room.players.set(cmd.userId, {
        userId: cmd.userId,
        username: cmd.username,
        avatar: cmd.avatar,
        isFounder: cmd.isFounder,
        carSpec: cmd.carSpec,
        customization: cmd.customization,
        upgrades: cmd.upgrades,
        ready: cmd.isQuickMatch,
        connected: true,
        xOffset: laneOffsets[slotIdx],
        distanceKm: 0,
        speedKmh: 0,
        score: 0,
        armor: maxArmor,
        maxArmor,
        isNitroActive: false,
        nearMissCount: 0,
        takedowns: 0,
        peakSpeedKmh: 0,
        sector: 1,
        finished: false,
        wrecked: false,
      });
      pushFeedItem(
        room,
        cmd.isQuickMatch ? `@${cmd.username} joined Quick Match` : `@${cmd.username} joined the grid`,
        'emerald',
        false
      );
    }

    room.emptySince = null;
    room.lastActivityAt = Date.now();
    broadcastRoomUpdate(room);
    syncRoomDirectory(room);
    if (room.isPublic && room.status === 'LOBBY') {
      scheduleQuickMatchAutoStart(room);
    }
    return;
  }

  if (cmd.kind === 'disconnect') {
    room.remoteUserIds.delete(cmd.userId);
    if (cmd.reason === 'leave') {
      handleOwnedPlayerLeave(room, cmd.userId, cmd.username);
    } else {
      handleOwnedPlayerDisconnect(room, cmd.userId, cmd.username);
    }
    return;
  }

  if (cmd.kind === 'msg') {
    const type = typeof cmd.msg.type === 'string' ? cmd.msg.type : '';
    void handleRoomAction(
      room,
      {
        userId: cmd.userId,
        username: cmd.username,
        avatar: cmd.avatar,
        isFounder: cmd.isFounder,
      },
      type,
      cmd.msg,
      Date.now(),
      (message) => {
        deliverToRoomUser(room, cmd.userId, { type: 'room:error', message });
      }
    );
  }
}

function ensureOwnedRoomCmdSubscription(room: Room): void {
  const bus = getRoomBus();
  if (!bus.isDistributed || ownedRoomCmdChannels.has(room.code)) return;
  ownedRoomCmdChannels.add(room.code);
  const code = room.code;
  void bus
    .subscribe(cmdChannel(code), (raw) => {
      handleOwnedRemoteCommand(code, raw);
    })
    .catch((err) => {
      console.error('Failed to subscribe owned room command channel:', err);
    });
}

function handleRemoteRoomEvent(code: string, raw: string): void {
  const subs = remoteRoomEvtSubs.get(code);
  if (!subs || subs.size === 0) return;

  let evt: RemoteRoomEvt;
  try {
    evt = JSON.parse(raw) as RemoteRoomEvt;
  } catch {
    return;
  }

  if (evt.kind === 'room_closed') {
    for (const [uid, sock] of Array.from(subs.entries())) {
      const m = socketToMeta.get(sock);
      if (m && m.roomCode === code) {
        m.roomCode = null;
      }
      sendJson(sock, { type: 'room:left' });
      subs.delete(uid);
    }
    unsubscribeRemoteRoomIfEmpty(code);
    return;
  }

  if (evt.kind === 'kick_remote') {
    const sock = subs.get(evt.targetUserId);
    if (sock) {
      if (evt.payload) {
        sendJson(sock, evt.payload);
      }
      subs.delete(evt.targetUserId);
      const m = socketToMeta.get(sock);
      if (m && m.roomCode === code) {
        m.roomCode = null;
      }
      unsubscribeRemoteRoomIfEmpty(code);
    }
    return;
  }

  if (evt.kind === 'direct') {
    const sock = subs.get(evt.targetUserId);
    if (sock) {
      sendJson(sock, evt.payload, Boolean(evt.droppable));
    }
    return;
  }

  if (evt.kind === 'direct_map') {
    for (const [uid, sock] of subs.entries()) {
      const payload = evt.byUser[String(uid)];
      if (payload !== undefined) {
        sendJson(sock, payload, Boolean(evt.droppable));
      }
    }
    return;
  }

  if (evt.kind === 'broadcast') {
    const droppable = Boolean(evt.droppable);
    for (const [uid, sock] of subs.entries()) {
      if (evt.exceptUserId !== undefined && uid === evt.exceptUserId) continue;
      sendJson(sock, evt.payload, droppable);
    }
  }
}

async function joinRemoteRoomViaBus(
  ws: WebSocket,
  meta: SocketMeta,
  code: string,
  loadout: {
    carSpec: CarSpecId;
    customization: CarCustomization;
    upgrades: CarUpgrades;
    isFounder: boolean;
  },
  isQuickMatch: boolean
): Promise<void> {
  const bus = getRoomBus();
  detachUserFromOtherRooms(meta.userId, code);

  let subs = remoteRoomEvtSubs.get(code);
  const needSubscribe = !subs;
  if (!subs) {
    subs = new Map();
    remoteRoomEvtSubs.set(code, subs);
  }
  const prevRemoteSock = subs.get(meta.userId);
  if (prevRemoteSock && prevRemoteSock !== ws) {
    const prevMeta = socketToMeta.get(prevRemoteSock);
    if (prevMeta && prevMeta.roomCode === code) {
      prevMeta.roomCode = null;
    }
    closeSocketSafely(prevRemoteSock, 4002, 'Replaced by a newer connection');
  }
  subs.set(meta.userId, ws);

  if (needSubscribe) {
    await bus.subscribe(evtChannel(code), (raw) => {
      handleRemoteRoomEvent(code, raw);
    });
  }

  meta.roomCode = code;
  const cmd: RemoteRoomCmd = {
    kind: 'join',
    originInstanceId: INSTANCE_ID,
    userId: meta.userId,
    username: meta.username,
    avatar: meta.avatar,
    isFounder: meta.isFounder,
    carSpec: loadout.carSpec,
    customization: loadout.customization,
    upgrades: loadout.upgrades,
    isQuickMatch,
  };
  await bus.publish(cmdChannel(code), JSON.stringify(cmd));
}

export function attachMultiplayerWebSocket(server: {
  on: (
    event: 'upgrade',
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  ) => void;
}): void {
  const allowedOrigins = buildAllowedOrigins();
  const isDev = process.env.NODE_ENV !== 'production';
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  activeWss = wss;

  const aliveSockets = new WeakMap<WebSocket, boolean>();
  const socketCookieSessions = new WeakMap<WebSocket, string>();
  const socketRates = new WeakMap<WebSocket, SocketRateState>();
  const socketIps = new WeakMap<WebSocket, string>();
  const socketAuthTimers = new WeakMap<WebSocket, ReturnType<typeof setTimeout>>();
  const socketQueues = new WeakMap<WebSocket, Promise<void>>();
  const socketQueueDepth = new WeakMap<WebSocket, number>();
  const releasedSockets = new WeakSet<WebSocket>();

  const clearAuthTimer = (ws: WebSocket): void => {
    const timer = socketAuthTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      socketAuthTimers.delete(ws);
    }
  };

  const releaseSocketIp = (ws: WebSocket): void => {
    if (releasedSockets.has(ws)) return;
    releasedSockets.add(ws);
    const ip = socketIps.get(ws);
    if (!ip) return;
    const next = (ipConnectionCounts.get(ip) ?? 1) - 1;
    if (next <= 0) {
      ipConnectionCounts.delete(ip);
    } else {
      ipConnectionCounts.set(ip, next);
    }
  };

  const enforceUserConnectionLimit = (userId: number, currentWs: WebSocket): void => {
    const existing: Array<{ ws: WebSocket; connectedAt: number }> = [];
    for (const [sock, meta] of socketToMeta.entries()) {
      if (sock !== currentWs && meta.userId === userId) {
        existing.push({ ws: sock, connectedAt: meta.connectedAt });
      }
    }
    if (existing.length < MAX_WS_CONNECTIONS_PER_USER) return;
    existing.sort((a, b) => a.connectedAt - b.connectedAt);
    const excess = existing.length - (MAX_WS_CONNECTIONS_PER_USER - 1);
    for (let i = 0; i < excess; i++) {
      const oldWs = existing[i].ws;
      closeSocketSafely(oldWs, 4003, 'Too many concurrent connections');
      detachSocketFromRoom(oldWs);
      socketToMeta.delete(oldWs);
    }
  };

  wss.on('error', (err) => {
    console.error('WebSocketServer error:', err);
  });

  if (activeHeartbeat) {
    clearInterval(activeHeartbeat);
  }
  activeHeartbeat = setInterval(() => {
    const now = Date.now();
    sweepStaleRooms(now);
    for (const client of wss.clients) {
      if (aliveSockets.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveSockets.set(client, false);
      const meta = socketToMeta.get(client);
      if (meta && now - meta.lastAuthCheckAt >= HEARTBEAT_AUTH_RECHECK_MS) {
        void verifySocketStillAuthorized(client, meta, now).catch(() => {
          closeSocketSafely(client, 4001, 'Unable to verify session');
        });
      }
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.ping();
        } catch {
          client.terminate();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => {
    if (activeHeartbeat) {
      clearInterval(activeHeartbeat);
      activeHeartbeat = null;
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url ?? '/';
    const pathname = (rawUrl.split('?')[0] || '/').replace(/\/+$/, '') || '/';
    if (pathname !== '/ws') {
      return;
    }

    socket.on('error', () => {
      // Ignore aborted handshake errors.
    });

    const originHeader = req.headers.origin;
    const originOk =
      typeof originHeader === 'string' && originHeader.trim().length > 0
        ? isOriginAllowed(originHeader, req.headers.host, allowedOrigins, isRequestSecure(req))
        : isDev && isLoopbackAddress(req.socket.remoteAddress);

    if (!originOk) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }

    const clientIp = getClientIpFromRequest(req);
    if ((ipConnectionCounts.get(clientIp) ?? 0) >= MAX_WS_CONNECTIONS_PER_IP) {
      try {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch (err) {
      console.error('WebSocket upgrade error:', err);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  wss.on('connection', (ws, req) => {
    const nowInit = Date.now();
    const clientIp = getClientIpFromRequest(req);
    socketIps.set(ws, clientIp);
    ipConnectionCounts.set(clientIp, (ipConnectionCounts.get(clientIp) ?? 0) + 1);

    aliveSockets.set(ws, true);
    socketRates.set(ws, {
      windowStart: nowInit,
      windowCount: 0,
      lastTelemetryAt: 0,
      violations: 0,
      dbWindowStart: nowInit,
      dbWindowCount: 0,
      dbViolations: 0,
    });
    socketQueues.set(ws, Promise.resolve());
    socketQueueDepth.set(ws, 0);

    const cookieSession = extractSessionCookie(req);
    if (cookieSession) {
      socketCookieSessions.set(ws, cookieSession);
    }

    const authTimer = setTimeout(() => {
      socketAuthTimers.delete(ws);
      if (!socketToMeta.has(ws)) {
        closeSocketSafely(ws, 4004, 'Authentication timeout');
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();
    socketAuthTimers.set(ws, authTimer);

    ws.on('pong', () => {
      aliveSockets.set(ws, true);
    });

    ws.on('error', (err) => {
      console.error('WebSocket client error:', err.message);
      clearAuthTimer(ws);
      releaseSocketIp(ws);
      detachSocketFromRoom(ws);
      socketToMeta.delete(ws);
    });

    const handleMessage = async (raw: Buffer | ArrayBuffer | Buffer[]): Promise<void> => {
      if (ws.readyState !== WebSocket.OPEN) return;
      aliveSockets.set(ws, true);
      const now = Date.now();
      const rate = socketRates.get(ws);
      if (rate) {
        if (now - rate.windowStart >= RATE_WINDOW_MS) {
          rate.windowStart = now;
          rate.windowCount = 1;
        } else {
          rate.windowCount += 1;
          if (rate.windowCount > RATE_MAX_MESSAGES_PER_WINDOW) {
            rate.violations += 1;
            if (rate.violations >= RATE_MAX_VIOLATIONS) {
              closeSocketSafely(ws, 1008, 'Rate limit exceeded');
              return;
            }
            sendJson(ws, { type: 'error', message: 'Sending messages too fast.' });
            return;
          }
        }
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        sendJson(ws, { type: 'error', message: 'Invalid message format.' });
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'auth') {
        const existingMeta = socketToMeta.get(ws);
        if (existingMeta) {
          clearAuthTimer(ws);
          sendJson(ws, {
            type: 'auth:ok',
            user: {
              id: existingMeta.userId,
              username: existingMeta.username,
              avatar: existingMeta.avatar,
              isFounder: existingMeta.isFounder,
            },
          });
          return;
        }

        if (isIpAuthThrottled(clientIp, now)) {
          sendJson(ws, { type: 'auth:error', message: 'Too many failed auth attempts.' });
          closeSocketSafely(ws, 4008, 'Too many failed auth attempts');
          return;
        }

        const token = typeof msg.token === 'string' ? msg.token.trim() : '';
        try {
          let dbUser = null;
          let authMode: 'session' | 'token' = 'session';
          let sessionIdHash: string | undefined;
          let tokenVersion: number | undefined;
          let tokenExp: number | undefined;

          // Match HTTP precedence: explicit bearer token first; cookie fallback only when absent.
          if (token) {
            const signedUser = verifyAuthToken(token);
            if (signedUser) {
              const candidate = (await findUserById(signedUser.id)) ?? null;
              if (candidate && candidate.token_version === signedUser.tokenVersion) {
                dbUser = candidate;
                authMode = 'token';
                tokenVersion = signedUser.tokenVersion;
                tokenExp = signedUser.exp;
              }
            } else {
              const verifiedBearerSession = await verifySessionId(token);
              if (verifiedBearerSession) {
                dbUser = verifiedBearerSession.dbUser;
                authMode = 'session';
                sessionIdHash = hashSessionId(token);
              }
            }
          } else {
            const cookieSessionId = socketCookieSessions.get(ws);
            if (cookieSessionId) {
              const verifiedSession = await verifySessionId(cookieSessionId);
              if (verifiedSession) {
                dbUser = verifiedSession.dbUser;
                authMode = 'session';
                sessionIdHash = hashSessionId(cookieSessionId);
              }
            }
          }

          if (!dbUser) {
            recordIpAuthFailure(clientIp, now);
            sendJson(ws, { type: 'auth:error', message: 'Invalid or expired session.' });
            closeSocketSafely(ws, 4001, 'Authentication failed');
            return;
          }

          const avatar = await getUserPublicAvatar(dbUser.id);
          const isFounder = Boolean(dbUser.is_founder);
          enforceUserConnectionLimit(dbUser.id, ws);
          clearAuthTimer(ws);
          socketToMeta.set(ws, {
            userId: dbUser.id,
            username: dbUser.username,
            avatar,
            isFounder,
            roomCode: null,
            authMode,
            sessionIdHash,
            tokenVersion,
            tokenExp,
            lastAuthCheckAt: now,
            connectedAt: now,
          });
          sendJson(ws, {
            type: 'auth:ok',
            user: {
              id: dbUser.id,
              username: dbUser.username,
              avatar,
              isFounder,
            },
          });
        } catch (err) {
          console.error('WebSocket auth error:', err);
          sendJson(ws, { type: 'auth:error', message: 'Unable to verify account right now.' });
          closeSocketSafely(ws, 4001, 'Authentication error');
        }
        return;
      }

      const meta = socketToMeta.get(ws);
      if (!meta) {
        sendJson(ws, { type: 'error', message: 'Please sign in before using multiplayer.' });
        return;
      }

      if (
        PRIVILEGED_RECHECK_TYPES.has(type) ||
        now - meta.lastAuthCheckAt >= AUTH_RECHECK_INTERVAL_MS
      ) {
        const stillOk = await verifySocketStillAuthorized(ws, meta, now);
        if (!stillOk) return;
      }

      if (DB_ACTION_TYPES.has(type) && rate) {
        if (now - rate.dbWindowStart >= DB_ACTION_RATE_WINDOW_MS) {
          rate.dbWindowStart = now;
          rate.dbWindowCount = 1;
        } else {
          rate.dbWindowCount += 1;
          if (rate.dbWindowCount > DB_ACTION_RATE_MAX_MESSAGES) {
            rate.dbViolations += 1;
            if (rate.dbViolations >= DB_ACTION_RATE_MAX_VIOLATIONS) {
              closeSocketSafely(ws, 1008, 'DB action rate limit exceeded');
              return;
            }
            sendJson(ws, {
              type: 'room:error',
              message: 'Too many room actions. Please wait a few seconds.',
            });
            return;
          }
        }
      }

      if (type === 'room:create' || type === 'room:quick_match') {
        try {
          const loadout = await resolveAuthoritativeLoadout(
            meta.userId,
            msg.carSpec,
            msg.customization
          );
          if (!loadout.ok) {
            sendJson(ws, { type: 'room:error', message: loadout.error });
            return;
          }
          meta.isFounder = loadout.isFounder;

          detachUserFromOtherRooms(meta.userId, null);
          const gameMode = resolveGameMode(msg.gameMode);
          const isPublic = type === 'room:quick_match';

          if (isPublic) {
            let openRoom: Room | null = null;
            for (const candidate of rooms.values()) {
              if (
                candidate.isPublic &&
                candidate.status === 'LOBBY' &&
                candidate.gameMode === gameMode &&
                candidate.players.size < MAX_PLAYERS_PER_ROOM
              ) {
                openRoom = candidate;
                break;
              }
            }

            if (openRoom) {
              const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
              const slotIdx = openRoom.players.size % laneOffsets.length;
              const maxArmor = computeRoomArmor(
                loadout.carSpec,
                loadout.upgrades,
                openRoom.gameMode
              );
              detachAndCloseReplacedRoomSocket(openRoom, meta.userId, ws);
              openRoom.players.set(meta.userId, {
                userId: meta.userId,
                username: meta.username,
                avatar: meta.avatar,
                isFounder: meta.isFounder,
                carSpec: loadout.carSpec,
                customization: loadout.customization,
                upgrades: loadout.upgrades,
                ready: true,
                connected: true,
                xOffset: laneOffsets[slotIdx],
                distanceKm: 0,
                speedKmh: 0,
                score: 0,
                armor: maxArmor,
                maxArmor,
                isNitroActive: false,
                nearMissCount: 0,
                takedowns: 0,
                peakSpeedKmh: 0,
                sector: 1,
                finished: false,
                wrecked: false,
              });
              openRoom.remoteUserIds.delete(meta.userId);
              openRoom.sockets.set(meta.userId, ws);
              openRoom.emptySince = null;
              openRoom.lastActivityAt = Date.now();
              meta.roomCode = openRoom.code;
              pushFeedItem(openRoom, `@${meta.username} joined Quick Match`, 'emerald', false);
              broadcastRoomUpdate(openRoom);
              syncRoomDirectory(openRoom);
              scheduleQuickMatchAutoStart(openRoom);
              return;
            }

            if (getRoomBus().isDistributed) {
              const remotePublic = await findOpenPublicRoomDirectory(gameMode, Date.now());
              if (remotePublic && remotePublic.instanceId !== INSTANCE_ID) {
                await joinRemoteRoomViaBus(ws, meta, remotePublic.code, loadout, true);
                return;
              }
            }
          }

          if (rooms.size >= MAX_ROOMS) {
            sweepStaleRooms(Date.now());
            if (rooms.size >= MAX_ROOMS) {
              sendJson(ws, {
                type: 'room:error',
                message: 'Server rooms are currently full. Please try again shortly.',
              });
              return;
            }
          }

          const code = generateRoomCode();
          const maxArmor = computeRoomArmor(loadout.carSpec, loadout.upgrades, gameMode);
          const player: RoomPlayerState = {
            userId: meta.userId,
            username: meta.username,
            avatar: meta.avatar,
            isFounder: meta.isFounder,
            carSpec: loadout.carSpec,
            customization: loadout.customization,
            upgrades: loadout.upgrades,
            ready: true,
            connected: true,
            xOffset: -0.45,
            distanceKm: 0,
            speedKmh: 0,
            score: 0,
            armor: maxArmor,
            maxArmor,
            isNitroActive: false,
            nearMissCount: 0,
            takedowns: 0,
            peakSpeedKmh: 0,
            sector: 1,
            finished: false,
            wrecked: false,
          };

          const room: Room = {
            code,
            hostUserId: meta.userId,
            status: 'LOBBY',
            gameMode,
            isPublic,
            trackSeed: generateTrackSeed(),
            countdownValue: 0,
            countdownTimer: null,
            raceTimeoutTimer: null,
            quickMatchTimer: null,
            telemetryTimer: null,
            telemetryDirty: false,
            raceStartedAt: null,
            matchId: null,
            startedPlayerCount: 0,
            players: new Map([[meta.userId, player]]),
            sockets: new Map([[meta.userId, ws]]),
            remoteUserIds: new Set(),
            lastTelemetryAt: new Map(),
            feedThrottles: new Map(),
            feed: [
              {
                id: `${Date.now()}-init`,
                text: isPublic
                  ? `Searching public grid (${gameMode.toUpperCase()})...`
                  : `@${meta.username} opened room ${code}`,
                tone: 'slate',
                at: Date.now(),
              },
            ],
            lastLeaderUserId: null,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            emptySince: null,
          };

          rooms.set(code, room);
          meta.roomCode = code;
          ensureOwnedRoomCmdSubscription(room);
          syncRoomDirectory(room);
          sendJson(ws, { type: 'room:update', room: serializeRoom(room, meta.userId) });
        } catch (err) {
          console.error('Room create error:', err);
          sendJson(ws, { type: 'room:error', message: 'Unable to create room right now.' });
        }
        return;
      }

      if (type === 'room:join') {
        const codeRaw = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
        if (!codeRaw) {
          sendJson(ws, { type: 'room:error', message: 'Enter a valid room code.' });
          return;
        }
        const room = rooms.get(codeRaw);
        if (!room) {
          if (getRoomBus().isDistributed) {
            try {
              const dir = await getRoomDirectory(codeRaw);
              if (dir && dir.instanceId !== INSTANCE_ID) {
                const loadout = await resolveAuthoritativeLoadout(
                  meta.userId,
                  msg.carSpec,
                  msg.customization
                );
                if (!loadout.ok) {
                  sendJson(ws, { type: 'room:error', message: loadout.error });
                  return;
                }
                meta.isFounder = loadout.isFounder;
                await joinRemoteRoomViaBus(ws, meta, codeRaw, loadout, false);
                return;
              }
            } catch (err) {
              console.error('Distributed room join error:', err);
              sendJson(ws, { type: 'room:error', message: 'Unable to join room right now.' });
              return;
            }
          }
          sendJson(ws, { type: 'room:error', message: `Room ${codeRaw} was not found.` });
          return;
        }
        const existing = room.players.get(meta.userId);
        if (room.status !== 'LOBBY' && !existing) {
          sendJson(ws, { type: 'room:error', message: 'That race is already underway.' });
          return;
        }
        if (!existing && room.players.size >= MAX_PLAYERS_PER_ROOM) {
          sendJson(ws, { type: 'room:error', message: 'Room is full (4/4 players).' });
          return;
        }

        detachUserFromOtherRooms(meta.userId, codeRaw);

        if (existing) {
          existing.connected = true;
          if (room.status === 'LOBBY') {
            try {
              const loadout = await resolveAuthoritativeLoadout(
                meta.userId,
                msg.carSpec,
                msg.customization
              );
              if (!loadout.ok) {
                sendJson(ws, { type: 'room:error', message: loadout.error });
                return;
              }
              meta.isFounder = loadout.isFounder;
              const maxArmor = computeRoomArmor(
                loadout.carSpec,
                loadout.upgrades,
                room.gameMode
              );
              existing.isFounder = loadout.isFounder;
              existing.carSpec = loadout.carSpec;
              existing.customization = loadout.customization;
              existing.upgrades = loadout.upgrades;
              existing.maxArmor = maxArmor;
              existing.armor = maxArmor;
            } catch (err) {
              console.error('Room rejoin loadout error:', err);
              sendJson(ws, { type: 'room:error', message: 'Unable to load garage data.' });
              return;
            }
          }
        } else {
          try {
            const loadout = await resolveAuthoritativeLoadout(
              meta.userId,
              msg.carSpec,
              msg.customization
            );
            if (!loadout.ok) {
              sendJson(ws, { type: 'room:error', message: loadout.error });
              return;
            }
            meta.isFounder = loadout.isFounder;
            const maxArmor = computeRoomArmor(
              loadout.carSpec,
              loadout.upgrades,
              room.gameMode
            );
            const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
            const slotIdx = room.players.size % laneOffsets.length;
            room.players.set(meta.userId, {
              userId: meta.userId,
              username: meta.username,
              avatar: meta.avatar,
              isFounder: meta.isFounder,
              carSpec: loadout.carSpec,
              customization: loadout.customization,
              upgrades: loadout.upgrades,
              ready: false,
              connected: true,
              xOffset: laneOffsets[slotIdx],
              distanceKm: 0,
              speedKmh: 0,
              score: 0,
              armor: maxArmor,
              maxArmor,
              isNitroActive: false,
              nearMissCount: 0,
              takedowns: 0,
              peakSpeedKmh: 0,
              sector: 1,
              finished: false,
              wrecked: false,
            });
            pushFeedItem(room, `@${meta.username} joined the grid`, 'emerald', false);
          } catch (err) {
            console.error('Room join loadout error:', err);
            sendJson(ws, { type: 'room:error', message: 'Unable to join room right now.' });
            return;
          }
        }

        detachAndCloseReplacedRoomSocket(room, meta.userId, ws);
        room.remoteUserIds.delete(meta.userId);
        room.sockets.set(meta.userId, ws);
        room.emptySince = null;
        room.lastActivityAt = Date.now();
        meta.roomCode = codeRaw;
        broadcastRoomUpdate(room);
        syncRoomDirectory(room);
        if (room.isPublic && room.status === 'LOBBY') {
          scheduleQuickMatchAutoStart(room);
        }
        return;
      }

      if (!meta.roomCode) {
        sendJson(ws, { type: 'room:error', message: 'You are not in a room.' });
        return;
      }

      if (type === 'room:leave') {
        leaveCurrentRoom(ws);
        sendJson(ws, { type: 'room:left' });
        return;
      }

      const room = rooms.get(meta.roomCode);
      if (!room) {
        if (getRoomBus().isDistributed && remoteRoomEvtSubs.get(meta.roomCode)?.has(meta.userId)) {
          if (type === 'race:telemetry' && rate) {
            const isFinishing = msg.finished === true;
            if (!isFinishing && now - rate.lastTelemetryAt < MIN_TELEMETRY_INTERVAL_MS) {
              return;
            }
            rate.lastTelemetryAt = now;
          }
          const cmd: RemoteRoomCmd = {
            kind: 'msg',
            originInstanceId: INSTANCE_ID,
            userId: meta.userId,
            username: meta.username,
            avatar: meta.avatar,
            isFounder: meta.isFounder,
            msg,
          };
          void getRoomBus()
            .publish(cmdChannel(meta.roomCode), JSON.stringify(cmd))
            .catch(() => {});
          return;
        }
        sendJson(ws, { type: 'room:error', message: 'You are not in a room.' });
        return;
      }

      await handleRoomAction(
        room,
        {
          userId: meta.userId,
          username: meta.username,
          avatar: meta.avatar,
          isFounder: meta.isFounder,
        },
        type,
        msg,
        now,
        (message) => sendJson(ws, { type: 'room:error', message })
      );
    };

    // Serialize async message processing per socket to prevent state races.
    ws.on('message', (raw) => {
      const depth = socketQueueDepth.get(ws) ?? 0;
      if (depth >= MAX_SOCKET_QUEUE_DEPTH) {
        return;
      }
      socketQueueDepth.set(ws, depth + 1);
      const prev = socketQueues.get(ws) ?? Promise.resolve();
      const next = prev
        .then(() => handleMessage(raw))
        .catch((err) => {
          console.error('WebSocket message error:', err);
        })
        .finally(() => {
          socketQueueDepth.set(ws, Math.max(0, (socketQueueDepth.get(ws) ?? 1) - 1));
        });
      socketQueues.set(ws, next);
    });

    ws.on('close', () => {
      clearAuthTimer(ws);
      releaseSocketIp(ws);
      detachSocketFromRoom(ws);
      socketToMeta.delete(ws);
    });
  });
}
