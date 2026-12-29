import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let tempDir = '';
let db: typeof import('../server/db.ts');

describe('SQLite persistence layer', () => {
  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-runner-db-'));
    process.env.REDLINE_DB_PATH = path.join(tempDir, 'test.db');
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;

    vi.resetModules();
    db = await import('../server/db.ts');
    await db.initDb();
  });

  afterAll(async () => {
    db?.stopMaintenancePruning();
    try {
      db?.getDbClient().close();
    } catch {
      // ignore close errors
    }
    delete process.env.REDLINE_DB_PATH;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('persists active solo runs and respects newer startedAt timestamps', async () => {
    const user = await db.createUser('SoloDriver', 'solodriver', 'salt:hash');
    const now = Date.now();

    await db.upsertActiveSoloRun(user.id, 'nonce_initial_run_1234', now, now + 60_000);
    const active1 = await db.getActiveSoloRun(user.id);
    expect(active1?.nonce).toBe('nonce_initial_run_1234');

    // Older startedAt should not overwrite newer active run
    await db.upsertActiveSoloRun(user.id, 'nonce_stale_older_0000', now - 10_000, now + 60_000);
    const afterStale = await db.getActiveSoloRun(user.id);
    expect(afterStale?.nonce).toBe('nonce_initial_run_1234');

    // Newer startedAt replaces the active run
    await db.upsertActiveSoloRun(user.id, 'nonce_newer_run_5678', now + 5_000, now + 90_000);
    const active2 = await db.getActiveSoloRun(user.id);
    expect(active2?.nonce).toBe('nonce_newer_run_5678');

    await db.clearActiveSoloRun(user.id);
    const cleared = await db.getActiveSoloRun(user.id);
    expect(cleared).toBeNull();
  });

  it('persists and clears account lockout state across calls', async () => {
    const key = 'ip:127.0.0.1:acct:racer';
    const now = Date.now();
    await db.upsertAccountLockoutState(key, 5, now, now + 15_000);

    const saved = await db.getAccountLockoutState(key);
    expect(saved).toEqual({
      count: 5,
      lastFailedAt: now,
      blockedUntil: now + 15_000,
    });

    await db.deleteAccountLockoutState(key);
    expect(await db.getAccountLockoutState(key)).toBeNull();
  });

  it('persists verified multiplayer runs and hides expired entries', async () => {
    const user = await db.createUser('MultiDriver', 'multidriver', 'salt:hash');
    const now = Date.now();

    await db.upsertVerifiedMultiplayerRun({
      matchId: 'match_valid_001',
      roomCode: 'ROOM',
      userId: user.id,
      gameMode: 'classic',
      carSpec: 'apex',
      score: 42_500,
      distanceKm: 6.4,
      sector: 6,
      peakSpeedKmh: 288,
      nearMisses: 9,
      takedowns: 4,
      raceStartedAt: now - 45_000,
      expiresAt: now + 600_000,
    });

    const loaded = await db.getVerifiedMultiplayerRun('match_valid_001', user.id);
    expect(loaded).not.toBeNull();
    expect(loaded?.score).toBe(42_500);
    expect(loaded?.roomCode).toBe('ROOM');

    await db.upsertVerifiedMultiplayerRun({
      matchId: 'match_expired_002',
      roomCode: 'ROOM',
      userId: user.id,
      gameMode: 'classic',
      carSpec: 'apex',
      score: 10_000,
      distanceKm: 2.0,
      sector: 2,
      peakSpeedKmh: 240,
      nearMisses: 2,
      takedowns: 1,
      raceStartedAt: now - 900_000,
      expiresAt: now - 1_000,
    });

    expect(await db.getVerifiedMultiplayerRun('match_expired_002', user.id)).toBeNull();
  });

  it('settleUserRun enforces runKey idempotency without double-crediting', async () => {
    const user = await db.createUser('SettleDriver', 'settledriver', 'salt:hash');

    const first = await db.settleUserRun({
      userId: user.id,
      runKey: 'solo:unique_key_abc',
      carSpec: 'apex',
      gameMode: 'classic',
      score: 15_000,
      distanceKm: 3.5,
      sector: 4,
      peakSpeedKmh: 265,
      nearMisses: 6,
      takedowns: 2,
      bossesDefeated: 1,
      isMultiplayer: false,
    });

    expect(first).not.toBeNull();
    expect(first?.totalCreditsEarned).toBeGreaterThan(0);
    expect(first?.stats.totalRuns).toBe(1);

    const duplicate = await db.settleUserRun({
      userId: user.id,
      runKey: 'solo:unique_key_abc',
      carSpec: 'apex',
      gameMode: 'classic',
      score: 15_000,
      distanceKm: 3.5,
      sector: 4,
      peakSpeedKmh: 265,
      nearMisses: 6,
      takedowns: 2,
      bossesDefeated: 1,
      isMultiplayer: false,
    });

    expect(duplicate).not.toBeNull();
    expect(duplicate?.totalCreditsEarned).toBe(0);
    expect(duplicate?.xpEarned).toBe(0);
    expect(duplicate?.stats.totalRuns).toBe(1);
    expect(duplicate?.stats.credits).toBe(first?.stats.credits);
  });

  it('inserts leaderboard scores and retrieves top ghost replay', async () => {
    const user = await db.createUser('BoardDriver', 'boarddriver', 'salt:hash');

    const inserted = await db.insertScore({
      userId: user.id,
      username: user.username,
      carSpec: 'apex',
      score: 28_400,
      distanceKm: 4.8,
      sector: 5,
      peakSpeedKmh: 274,
      nearMisses: 12,
      takedowns: 3,
      mode: 'solo',
      gameMode: 'classic',
      ghostSamples: [
        { t: 0, d: 0, x: 0 },
        { t: 1, d: 0.1, x: 0.2 },
        { t: 2, d: 0.2, x: -0.2 },
        { t: 3, d: 0.3, x: 0 },
        { t: 4, d: 0.4, x: 0.1, n: true },
      ],
    });

    expect(inserted.updated).toBe(true);
    expect(inserted.id).toBeGreaterThan(0);

    const board = await db.getLeaderboardData('apex', 'classic', user.id, 10);
    expect(board.entries.length).toBeGreaterThanOrEqual(1);
    expect(board.myEntry?.username).toBe('BoardDriver');
    expect(board.myEntry?.score).toBe(28_400);

    const ghost = await db.getTopGhostReplay('classic', 'apex');
    expect(ghost).not.toBeNull();
    expect(ghost?.username).toBe('BoardDriver');
    expect(ghost?.samples.length).toBe(5);
  });

  it('persists rate limit counters across DbRateLimitStore instances and handles expiry', async () => {
    const { DbRateLimitStore } = await import('../server/middleware.ts');
    const storeA = new DbRateLimitStore('rl:test:');
    const storeB = new DbRateLimitStore('rl:test:');
    storeA.init({ windowMs: 2_000 } as Parameters<typeof storeA.init>[0]);
    storeB.init({ windowMs: 2_000 } as Parameters<typeof storeB.init>[0]);

    const r1 = await storeA.increment('198.51.100.1');
    expect(r1.totalHits).toBe(1);
    const r2 = await storeB.increment('198.51.100.1');
    expect(r2.totalHits).toBe(2);

    const fetched = await storeA.get('198.51.100.1');
    expect(fetched?.totalHits).toBe(2);

    await storeB.decrement('198.51.100.1');
    const afterDec = await storeA.get('198.51.100.1');
    expect(afterDec?.totalHits).toBe(1);

    await storeA.resetKey('198.51.100.1');
    expect(await storeB.get('198.51.100.1')).toBeUndefined();

    // Verify expired window rolls over to hits = 1
    const past = Date.now() - 10_000;
    await db.incrementRateLimitHit('rl:test:expired-ip', 2_000, past);
    const rolled = await db.incrementRateLimitHit('rl:test:expired-ip', 5_000, Date.now());
    expect(rolled.hits).toBe(1);
  });

  it('persists, queries, and cleans up room_directory entries', async () => {
    const now = Date.now();
    await db.upsertRoomDirectory({
      code: 'ABCD23',
      instanceId: 'inst-alpha',
      status: 'LOBBY',
      gameMode: 'blitz',
      isPublic: true,
      playerCount: 1,
      maxPlayers: 4,
      updatedAt: now,
      expiresAt: now + 60_000,
    });
    await db.upsertRoomDirectory({
      code: 'PRIV99',
      instanceId: 'inst-beta',
      status: 'LOBBY',
      gameMode: 'blitz',
      isPublic: false,
      playerCount: 2,
      maxPlayers: 4,
      updatedAt: now,
      expiresAt: now + 60_000,
    });
    await db.upsertRoomDirectory({
      code: 'EXPD11',
      instanceId: 'inst-alpha',
      status: 'LOBBY',
      gameMode: 'blitz',
      isPublic: true,
      playerCount: 1,
      maxPlayers: 4,
      updatedAt: now - 120_000,
      expiresAt: now - 5_000,
    });

    const found = await db.getRoomDirectory('ABCD23', now);
    expect(found).not.toBeNull();
    expect(found?.instanceId).toBe('inst-alpha');
    expect(found?.isPublic).toBe(true);

    expect(await db.getRoomDirectory('EXPD11', now)).toBeNull();

    const quickMatch = await db.findOpenPublicRoomDirectory('blitz', now);
    expect(quickMatch?.code).toBe('ABCD23');

    await db.deleteInstanceRooms('inst-alpha');
    expect(await db.getRoomDirectory('ABCD23', now)).toBeNull();
    expect(await db.getRoomDirectory('PRIV99', now)).not.toBeNull();

    await db.deleteRoomDirectory('PRIV99');
    expect(await db.getRoomDirectory('PRIV99', now)).toBeNull();
  });

  it('builds typed cache keys, invalidates user progress, and optimizes local SQLite', async () => {
    const cacheMod = await import('../server/db/cache.ts');
    const maintMod = await import('../server/db/maintenance.ts');

    expect(cacheMod.makeLeaderboardKey('apex', 'classic')).toBe('apex:classic');
    expect(cacheMod.makeGhostKey('blitz')).toBe('blitz:__any__');
    expect(cacheMod.makeGhostKey('blitz', 'apex')).toBe('blitz:apex');
    expect(cacheMod.makeGhostKey('blitz', 'not_a_car')).toBe('blitz:__any__');

    const user = await db.createUser('CacheRacer', 'cacheracer', 'salt:hash');
    await db.insertScore({
      userId: user.id,
      username: user.username,
      carSpec: 'apex',
      score: 99_999,
      distanceKm: 12.0,
      sector: 10,
      peakSpeedKmh: 285,
      nearMisses: 25,
      takedowns: 10,
      mode: 'solo',
      gameMode: 'classic',
      ghostSamples: [
        { t: 0, d: 0, x: 0 },
        { t: 1, d: 0.1, x: 0 },
        { t: 2, d: 0.2, x: 0 },
        { t: 3, d: 0.3, x: 0 },
      ],
    });

    await db.getLeaderboardData('all', 'classic', user.id, 10);
    await db.getTopGhostReplay('classic', 'apex');
    expect(cacheMod.leaderboardCache.has('all:classic')).toBe(true);
    expect(cacheMod.ghostCache.has('classic:apex')).toBe(true);

    cacheMod.invalidateUserProgress(user.id, { username: user.username });
    expect(cacheMod.leaderboardCache.has('all:classic')).toBe(false);
    expect(cacheMod.ghostCache.has('classic:apex')).toBe(false);

    const opt = await maintMod.optimizeLocalSqlite({ runVacuum: true });
    expect(opt.ran).toBe(true);
    expect(opt.vacuumed).toBe(true);
  });
});

