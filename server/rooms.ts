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
  extractSessionCookie,
  hashSessionId,
  isOriginAllowed,
  signRunToken,
  validateRunMetrics,
  verifyAuthToken,
  verifySessionId,
} from './auth.ts';
import {
  extractCloudGarage,
  findUserById,
  getUserAvatar,
  recordMultiplayerMatch,
} from './db.ts';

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
  players: Map<number, RoomPlayerState>;
  sockets: Map<number, WebSocket>;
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
  sessionIdHash?: string;
  connectedAt: number;
}

interface SocketRateState {
  windowStart: number;
  windowCount: number;
  lastTelemetryAt: number;
  violations: number;
}

interface VerifiedMultiplayerRunRecord {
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
const MAX_WS_PAYLOAD_BYTES = 16 * 1024;
const MAX_WS_CONNECTIONS_PER_IP = 16;
const MAX_WS_CONNECTIONS_PER_USER = 2;
const TELEMETRY_TICK_MS = 85;
const MIN_TELEMETRY_INTERVAL_MS = 35;
const RATE_WINDOW_MS = 2_000;
const RATE_MAX_MESSAGES_PER_WINDOW = 25;
const RATE_MAX_VIOLATIONS = 15;
const HEARTBEAT_INTERVAL_MS = 25_000;
const LOBBY_IDLE_TTL_MS = 30 * 60 * 1000;
const FINISHED_IDLE_TTL_MS = 15 * 60 * 1000;
const EMPTY_ROOM_GRACE_MS = 2 * 60 * 1000;
const VERIFIED_MP_RUN_TTL_MS = 30 * 60 * 1000;
const MAX_VERIFIED_MP_RUNS = 500;
const MIN_TELEMETRY_ELAPSED_MS = 1_500;

const rooms = new Map<string, Room>();
const socketToMeta = new Map<WebSocket, SocketMeta>();
const ipConnectionCounts = new Map<string, number>();
const verifiedMultiplayerRuns = new Map<string, VerifiedMultiplayerRunRecord[]>();
let activeWss: WebSocketServer | null = null;
let activeHeartbeat: ReturnType<typeof setInterval> | null = null;

function resolveGameMode(raw: unknown): SoloGameMode {
  return typeof raw === 'string' && VALID_GAME_MODES.has(raw as SoloGameMode)
    ? (raw as SoloGameMode)
    : 'classic';
}

function getUpgradeClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim().length > 0) {
    const parts = xff
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      // Matches app.set('trust proxy', 1): use the right-most hop appended by the trusted proxy.
      return parts[parts.length - 1];
    }
  }
  return req.socket.remoteAddress || 'unknown';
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
  return Math.min(2000, Math.ceil(theoreticalPeak * 1.18 + 30));
}

function generateRoomCode(): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function generateTrackSeed(): number {
  return crypto.randomInt(1, 1_000_001);
}

function pruneVerifiedMultiplayerRuns(now = Date.now()): void {
  for (const [key, list] of verifiedMultiplayerRuns.entries()) {
    const alive = list.filter((entry) => entry.expiresAt > now);
    if (alive.length === 0) {
      verifiedMultiplayerRuns.delete(key);
    } else if (alive.length !== list.length) {
      verifiedMultiplayerRuns.set(key, alive);
    }
  }
  while (verifiedMultiplayerRuns.size > MAX_VERIFIED_MP_RUNS) {
    const oldestKey = verifiedMultiplayerRuns.keys().next().value;
    if (oldestKey === undefined) break;
    verifiedMultiplayerRuns.delete(oldestKey);
  }
}

function recordVerifiedMultiplayerRun(room: Room, player: RoomPlayerState): void {
  const now = Date.now();
  const key = `${room.code}:${player.userId}`;
  const raceStartedAt = room.raceStartedAt ?? now;
  const existing = (verifiedMultiplayerRuns.get(key) ?? []).filter(
    (entry) => entry.expiresAt > now && entry.raceStartedAt !== raceStartedAt
  );
  existing.push({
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
  });
  verifiedMultiplayerRuns.delete(key);
  verifiedMultiplayerRuns.set(key, existing.slice(-3));
  if (verifiedMultiplayerRuns.size > MAX_VERIFIED_MP_RUNS) {
    pruneVerifiedMultiplayerRuns(now);
  }
}

export function verifyMultiplayerRun(params: {
  userId: number;
  roomCode: string | undefined;
  carSpec: string;
  gameMode: SoloGameMode;
  startedAt?: number;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
}): { ok: true } | { ok: false; error: string } {
  const cleanRoom = typeof params.roomCode === 'string' ? params.roomCode.trim().toUpperCase() : '';
  if (!cleanRoom) {
    return { ok: false, error: 'Missing multiplayer room verification.' };
  }

  const now = Date.now();
  const key = `${cleanRoom}:${params.userId}`;
  const candidates = (verifiedMultiplayerRuns.get(key) ?? []).filter(
    (entry) => entry.expiresAt > now
  );
  if (candidates.length === 0) {
    return { ok: false, error: 'No verified multiplayer race finish found for this room.' };
  }

  // Match the specific race instance when startedAt is supplied from the signed run token.
  let matched = candidates[candidates.length - 1];
  if (typeof params.startedAt === 'number' && Number.isFinite(params.startedAt)) {
    const byTime = candidates.find(
      (entry) => Math.abs(entry.raceStartedAt - params.startedAt!) < 15_000
    );
    if (byTime) {
      matched = byTime;
    }
  }

  if (matched.gameMode !== params.gameMode || matched.carSpec !== params.carSpec) {
    return { ok: false, error: 'Multiplayer run vehicle or mode does not match room record.' };
  }

  if (
    params.score > matched.score + 250 ||
    params.distanceKm > matched.distanceKm + 0.25 ||
    params.sector > matched.sector ||
    params.peakSpeedKmh > matched.peakSpeedKmh + 15 ||
    params.nearMisses > matched.nearMisses + 1 ||
    params.takedowns > matched.takedowns + 1
  ) {
    return { ok: false, error: 'Submitted multiplayer stats exceed verified room telemetry.' };
  }

  return { ok: true };
}

function serializeRoom(room: Room) {
  return {
    code: room.code,
    hostUserId: room.hostUserId,
    status: room.status,
    gameMode: room.gameMode,
    isPublic: room.isPublic,
    trackSeed: room.trackSeed,
    countdownValue: room.countdownValue,
    players: Array.from(room.players.values()),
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

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room: Room, payload: unknown, exceptUserId?: number): void {
  if (room.sockets.size === 0) return;
  const serialized = JSON.stringify(payload);
  for (const [uid, sock] of room.sockets.entries()) {
    if (exceptUserId !== undefined && uid === exceptUserId) continue;
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(serialized);
    }
  }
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
    broadcastRoom(room, { type: 'room:feed', item, feed: room.feed.slice(-8) });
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
    if (!room.telemetryDirty || room.sockets.size < 2) {
      return;
    }
    room.telemetryDirty = false;
    broadcastRoom(room, {
      type: 'room:telemetry',
      players: serializeTelemetryPlayers(room),
    });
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

function detachAndCloseReplacedRoomSocket(room: Room, userId: number, nextWs: WebSocket): void {
  const prevWs = room.sockets.get(userId);
  if (!prevWs || prevWs === nextWs) return;
  room.sockets.delete(userId);
  const prevMeta = socketToMeta.get(prevWs);
  if (prevMeta && prevMeta.roomCode === room.code) {
    prevMeta.roomCode = null;
  }
  try {
    prevWs.close(4002, 'Replaced by a newer connection');
  } catch {
    try {
      prevWs.terminate();
    } catch {
      // ignore
    }
  }
}

function sweepStaleRooms(now = Date.now()): void {
  pruneVerifiedMultiplayerRuns(now);
  for (const [code, room] of rooms.entries()) {
    const emptyExpired =
      room.sockets.size === 0 &&
      room.emptySince !== null &&
      now - room.emptySince >= EMPTY_ROOM_GRACE_MS;
    const lobbyExpired =
      room.status === 'LOBBY' && now - room.lastActivityAt >= LOBBY_IDLE_TTL_MS;
    const finishedExpired =
      room.status === 'FINISHED' && now - room.lastActivityAt >= FINISHED_IDLE_TTL_MS;

    if (emptyExpired || lobbyExpired || finishedExpired) {
      cleanupRoomTimers(room);
      rooms.delete(code);
      for (const sock of room.sockets.values()) {
        const meta = socketToMeta.get(sock);
        if (meta && meta.roomCode === code) {
          meta.roomCode = null;
        }
      }
    }
  }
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
  // Always read authoritative upgrades from the database, never from the WebSocket client payload.
  const upgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

  return {
    ok: true,
    carSpec,
    customization,
    upgrades,
    isFounder: Boolean(dbUser.is_founder),
  };
}

function startRoomCountdown(room: Room): void {
  if (room.status !== 'LOBBY') return;

  cleanupRoomTimers(room);
  room.status = 'COUNTDOWN';
  room.trackSeed = generateTrackSeed();
  room.countdownValue = 3;
  room.raceStartedAt = null;
  room.lastLeaderUserId = null;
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
  broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });

  room.countdownTimer = setInterval(() => {
    room.countdownValue -= 1;
    room.lastActivityAt = Date.now();
    if (room.countdownValue <= 0) {
      if (room.countdownTimer) {
        clearInterval(room.countdownTimer);
        room.countdownTimer = null;
      }
      room.status = 'RACING';
      room.countdownValue = 0;
      room.raceStartedAt = Date.now();

      // Issue a single-player-scoped signed runToken per racer so clients cannot self-mint MP tokens.
      const serializedRoom = serializeRoom(room);
      for (const [uid, sock] of room.sockets.entries()) {
        const player = room.players.get(uid);
        const runToken = player
          ? signRunToken({
              userId: uid,
              carSpec: player.carSpec,
              gameMode: room.gameMode,
              isMultiplayer: true,
              roomCode: room.code,
            })
          : undefined;
        sendJson(sock, {
          type: 'room:race_start',
          room: serializedRoom,
          runToken,
        });
      }

      startTelemetryTimer(room);

      room.raceTimeoutTimer = setTimeout(() => {
        finishRace(room);
      }, 5 * 60 * 1000);
    } else {
      broadcastRoom(room, {
        type: 'room:countdown',
        countdownValue: room.countdownValue,
        room: serializeRoom(room),
      });
    }
  }, 1000);
}

function scheduleQuickMatchAutoStart(room: Room): void {
  if (!room.isPublic || room.status !== 'LOBBY' || room.players.size < 2) return;
  if (room.quickMatchTimer) return;
  pushFeedItem(room, 'Grid matched! Launching in 5s...', 'emerald', true);
  room.quickMatchTimer = setTimeout(() => {
    room.quickMatchTimer = null;
    if (room.status === 'LOBBY' && room.players.size >= 2) {
      startRoomCountdown(room);
    }
  }, 5000);
}

function detachSocketFromRoom(ws: WebSocket): void {
  const meta = socketToMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  meta.roomCode = null;
  if (!room) return;

  if (room.sockets.get(meta.userId) === ws) {
    room.sockets.delete(meta.userId);
  }
  room.lastActivityAt = Date.now();

  if (room.status === 'RACING') {
    const player = room.players.get(meta.userId);
    if (player) {
      player.connected = false;
    }
    if (room.lastLeaderUserId === meta.userId) {
      room.lastLeaderUserId = null;
    }
    if (room.sockets.size === 0) {
      room.emptySince = Date.now();
    }
    checkAllFinished(room);
    return;
  }

  room.players.delete(meta.userId);
  if (room.lastLeaderUserId === meta.userId) {
    room.lastLeaderUserId = null;
  }

  if (room.players.size === 0) {
    cleanupRoomTimers(room);
    rooms.delete(room.code);
    return;
  }

  if (room.sockets.size === 0) {
    room.emptySince = Date.now();
  }

  if (room.players.size < 2 && room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }

  if (room.hostUserId === meta.userId) {
    const nextPlayer = room.players.values().next().value;
    if (nextPlayer) {
      room.hostUserId = nextPlayer.userId;
    }
  }

  pushFeedItem(room, `@${meta.username} left the room`, 'slate', false);
  broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
}

function leaveCurrentRoom(ws: WebSocket): void {
  const meta = socketToMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  meta.roomCode = null;
  if (!room) return;

  if (room.sockets.get(meta.userId) === ws) {
    room.sockets.delete(meta.userId);
  }
  room.players.delete(meta.userId);
  if (room.lastLeaderUserId === meta.userId) {
    room.lastLeaderUserId = null;
  }
  room.lastActivityAt = Date.now();

  if (room.players.size === 0) {
    cleanupRoomTimers(room);
    rooms.delete(room.code);
    return;
  }

  if (room.sockets.size === 0) {
    room.emptySince = Date.now();
  }

  if (room.players.size < 2 && room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }

  if (room.hostUserId === meta.userId) {
    const nextPlayer = room.players.values().next().value;
    if (nextPlayer) {
      room.hostUserId = nextPlayer.userId;
    }
  }

  pushFeedItem(room, `@${meta.username} left the room`, 'slate', false);

  if (room.status === 'RACING') {
    checkAllFinished(room);
  }

  broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
}

function finishRace(room: Room): void {
  if (room.status === 'FINISHED') return;
  cleanupRoomTimers(room);
  room.status = 'FINISHED';
  room.lastActivityAt = Date.now();

  for (const player of room.players.values()) {
    if (!player.finished) {
      player.finished = true;
    }
    recordVerifiedMultiplayerRun(room, player);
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

  if (standings.length > 0) {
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

  broadcastRoom(room, {
    type: 'room:finished',
    room: serializeRoom(room),
    standings,
  });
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

export function disconnectSessionSockets(sessionIdHash: string): void {
  if (!sessionIdHash) return;
  for (const [sock, meta] of Array.from(socketToMeta.entries())) {
    if (meta.sessionIdHash !== sessionIdHash) continue;
    try {
      sock.close(4001, 'Session signed out');
    } catch {
      try {
        sock.terminate();
      } catch {
        // ignore
      }
    }
    detachSocketFromRoom(sock);
    socketToMeta.delete(sock);
  }
}

export function disconnectUserSockets(userId: number): void {
  for (const [sock, meta] of Array.from(socketToMeta.entries())) {
    if (meta.userId !== userId) continue;
    try {
      sock.close(4001, 'Session invalidated');
    } catch {
      try {
        sock.terminate();
      } catch {
        // ignore
      }
    }
    leaveCurrentRoom(sock);
    socketToMeta.delete(sock);
  }
}

export function closeMultiplayerWebSocket(): void {
  if (activeHeartbeat) {
    clearInterval(activeHeartbeat);
    activeHeartbeat = null;
  }
  for (const room of rooms.values()) {
    cleanupRoomTimers(room);
  }
  rooms.clear();
  socketToMeta.clear();
  ipConnectionCounts.clear();
  verifiedMultiplayerRuns.clear();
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
  const releasedSockets = new WeakSet<WebSocket>();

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
      try {
        oldWs.close(4003, 'Too many concurrent connections');
      } catch {
        try {
          oldWs.terminate();
        } catch {
          // ignore
        }
      }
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
    sweepStaleRooms(Date.now());
    for (const client of wss.clients) {
      if (aliveSockets.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveSockets.set(client, false);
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
      // Ignore aborted handshake socket errors so the Node process stays alive
    });

    const originHeader = req.headers.origin;
    const originOk =
      typeof originHeader === 'string' && originHeader.trim().length > 0
        ? isOriginAllowed(originHeader, req.headers.host, allowedOrigins)
        : isDev;

    if (!originOk) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }

    const clientIp = getUpgradeClientIp(req);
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
    const clientIp = getUpgradeClientIp(req);
    socketIps.set(ws, clientIp);
    ipConnectionCounts.set(clientIp, (ipConnectionCounts.get(clientIp) ?? 0) + 1);

    aliveSockets.set(ws, true);
    socketRates.set(ws, {
      windowStart: Date.now(),
      windowCount: 0,
      lastTelemetryAt: 0,
      violations: 0,
    });

    const cookieSession = extractSessionCookie(req);
    if (cookieSession) {
      socketCookieSessions.set(ws, cookieSession);
    }

    ws.on('pong', () => {
      aliveSockets.set(ws, true);
    });

    ws.on('error', (err) => {
      console.error('WebSocket client error:', err.message);
      releaseSocketIp(ws);
      detachSocketFromRoom(ws);
      socketToMeta.delete(ws);
    });

    ws.on('message', async (raw) => {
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
              try {
                ws.close(1008, 'Rate limit exceeded');
              } catch {
                ws.terminate();
              }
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
        const token = typeof msg.token === 'string' ? msg.token : '';
        try {
          let dbUser = null;
          let sessionIdHash: string | undefined;
          const cookieSessionId = socketCookieSessions.get(ws);
          if (cookieSessionId) {
            const verifiedSession = await verifySessionId(cookieSessionId);
            if (verifiedSession) {
              dbUser = verifiedSession.dbUser;
              sessionIdHash = hashSessionId(cookieSessionId);
            }
          }

          if (!dbUser && token) {
            const signedUser = verifyAuthToken(token);
            if (signedUser) {
              const candidate = (await findUserById(signedUser.id)) ?? null;
              if (candidate && candidate.token_version === signedUser.tokenVersion) {
                dbUser = candidate;
              }
            } else {
              const verifiedBearerSession = await verifySessionId(token);
              if (verifiedBearerSession) {
                dbUser = verifiedBearerSession.dbUser;
                sessionIdHash = hashSessionId(token);
              }
            }
          }

          if (!dbUser) {
            sendJson(ws, { type: 'auth:error', message: 'Invalid or expired session.' });
            return;
          }

          const avatar = await getUserAvatar(dbUser.id);
          const isFounder = Boolean(dbUser.is_founder);
          enforceUserConnectionLimit(dbUser.id, ws);
          socketToMeta.set(ws, {
            userId: dbUser.id,
            username: dbUser.username,
            avatar,
            isFounder,
            roomCode: null,
            sessionIdHash,
            connectedAt: Date.now(),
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
        }
        return;
      }

      const meta = socketToMeta.get(ws);
      if (!meta) {
        sendJson(ws, { type: 'error', message: 'Please sign in before using multiplayer.' });
        return;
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

          leaveCurrentRoom(ws);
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
              openRoom.sockets.set(meta.userId, ws);
              openRoom.emptySince = null;
              openRoom.lastActivityAt = Date.now();
              meta.roomCode = openRoom.code;
              pushFeedItem(openRoom, `@${meta.username} joined Quick Match`, 'emerald', false);
              broadcastRoom(openRoom, { type: 'room:update', room: serializeRoom(openRoom) });
              scheduleQuickMatchAutoStart(openRoom);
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
            players: new Map([[meta.userId, player]]),
            sockets: new Map([[meta.userId, ws]]),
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
          sendJson(ws, { type: 'room:update', room: serializeRoom(room) });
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

        if (meta.roomCode && meta.roomCode !== codeRaw) {
          leaveCurrentRoom(ws);
        }

        if (existing) {
          existing.connected = true;
          // Only permit loadout/armor updates while in LOBBY; never reset mid-race state on rejoin.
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
        room.sockets.set(meta.userId, ws);
        room.emptySince = null;
        room.lastActivityAt = Date.now();
        meta.roomCode = codeRaw;
        broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        if (room.isPublic && room.status === 'LOBBY') {
          scheduleQuickMatchAutoStart(room);
        }
        return;
      }

      const room = meta.roomCode ? rooms.get(meta.roomCode) : undefined;
      if (!room) {
        sendJson(ws, { type: 'room:error', message: 'You are not in a room.' });
        return;
      }

      if (type === 'room:leave') {
        leaveCurrentRoom(ws);
        sendJson(ws, { type: 'room:left' });
        return;
      }

      if (type === 'room:mode') {
        if (room.hostUserId !== meta.userId || room.status !== 'LOBBY') return;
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
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        }
        return;
      }

      if (type === 'room:car') {
        const player = room.players.get(meta.userId);
        if (!player || room.status !== 'LOBBY') return;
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
          player.isFounder = loadout.isFounder;
          player.carSpec = loadout.carSpec;
          player.customization = loadout.customization;
          player.upgrades = loadout.upgrades;
          const maxArmor = computeRoomArmor(player.carSpec, player.upgrades, room.gameMode);
          player.maxArmor = maxArmor;
          player.armor = maxArmor;
          room.lastActivityAt = Date.now();
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        } catch (err) {
          console.error('Room car update error:', err);
          sendJson(ws, { type: 'room:error', message: 'Unable to update vehicle right now.' });
        }
        return;
      }

      if (type === 'room:ready') {
        const player = room.players.get(meta.userId);
        if (player && room.status === 'LOBBY') {
          player.ready = typeof msg.ready === 'boolean' ? msg.ready : !player.ready;
          room.lastActivityAt = Date.now();
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        }
        return;
      }

      if (type === 'room:start') {
        if (room.hostUserId !== meta.userId) {
          sendJson(ws, { type: 'room:error', message: 'Only the host can start the race.' });
          return;
        }
        startRoomCountdown(room);
        return;
      }

      if (type === 'room:rematch') {
        if (room.hostUserId !== meta.userId || room.status !== 'FINISHED') return;
        cleanupRoomTimers(room);
        room.status = 'LOBBY';
        room.raceStartedAt = null;
        room.lastLeaderUserId = null;
        room.lastActivityAt = Date.now();
        for (const p of room.players.values()) {
          p.ready = p.userId === room.hostUserId || room.isPublic;
          p.finished = false;
          p.wrecked = false;
        }
        pushFeedItem(room, 'Returned to lobby for rematch', 'slate', false);
        broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        if (room.isPublic) {
          scheduleQuickMatchAutoStart(room);
        }
        return;
      }

      if (type === 'race:telemetry' && room.status === 'RACING') {
        const player = room.players.get(meta.userId);
        if (!player || player.finished) return;

        const isFinishing = msg.finished === true;
        if (rate && !isFinishing && now - rate.lastTelemetryAt < MIN_TELEMETRY_INTERVAL_MS) {
          return;
        }
        if (rate) {
          rate.lastTelemetryAt = now;
        }

        const prevTakedowns = player.takedowns;
        const prevSector = player.sector;

        const num = (v: unknown, fallback: number, min: number, max: number) =>
          typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

        const nextXOffset = num(msg.xOffset, player.xOffset, -1.2, 1.2);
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

        const elapsedMs = Math.max(
          MIN_TELEMETRY_ELAPSED_MS,
          now - (room.raceStartedAt ?? now)
        );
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

        player.xOffset = nextXOffset;
        player.armor = nextArmor;
        player.isNitroActive = nextNitro;

        if (metricsCheck.ok) {
          player.distanceKm = candidateDistance;
          player.speedKmh = candidateSpeed;
          player.score = candidateScore;
          player.nearMissCount = candidateNearMiss;
          player.takedowns = candidateTakedowns;
          player.peakSpeedKmh = candidatePeakSpeed;
          player.sector = candidateSector;
        } else if (!isFinishing) {
          // Ignore implausible mid-race stat spikes without disconnecting legitimate jitter.
          return;
        }

        room.lastActivityAt = now;
        room.telemetryDirty = true;

        if (isFinishing) {
          player.finished = true;
          player.wrecked = Boolean(msg.wrecked);
          recordVerifiedMultiplayerRun(room, player);
        }

        if (player.takedowns > prevTakedowns) {
          pushFeedItem(room, `@${player.username} scored a Takedown!`, 'amber', true);
        }
        if (player.sector > prevSector) {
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

        if (room.players.size >= 2) {
          let leader: RoomPlayerState | null = null;
          for (const p of room.players.values()) {
            if (!leader || p.score > leader.score) leader = p;
          }
          if (leader && leader.score > 250 && leader.userId !== room.lastLeaderUserId) {
            if (room.lastLeaderUserId !== null) {
              pushFeedItem(room, `@${leader.username} seized P1 lead!`, 'emerald', true);
            }
            room.lastLeaderUserId = leader.userId;
          }
        }

        if (player.finished) {
          checkAllFinished(room);
        }
      }
    });

    ws.on('close', () => {
      releaseSocketIp(ws);
      detachSocketFromRoom(ws);
      socketToMeta.delete(ws);
    });
  });
}