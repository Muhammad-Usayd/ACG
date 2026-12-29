import { describe, expect, it } from 'vitest';
import { EffectsPool, MAX_PARTICLES, MAX_SKIDS } from '../src/game/effectsPool.ts';
import {
  TrafficWorld,
  clampTrafficOffset,
  laneToOffset,
} from '../src/game/trafficSystem.ts';

function createRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('EffectsPool', () => {
  it('preallocates fixed particle and skid pools and updates/expires entries cleanly', () => {
    const pool = new EffectsPool();
    expect(pool.particles).toHaveLength(MAX_PARTICLES);
    expect(pool.skids).toHaveLength(MAX_SKIDS);

    const spawned = pool.spawnParticle(100, 200, 50, -30, 0.5, 4, '#CBD5E1', 0.8, 'smoke');
    expect(spawned).toBe(true);
    expect(pool.particles.filter((p) => p.active)).toHaveLength(1);

    pool.addSkid(10, 20, 14, 40, 0.6, 1.0);
    expect(pool.skids[0].alpha).toBeCloseTo(0.6);

    pool.update(100, 0.25);
    const active = pool.particles.find((p) => p.active);
    expect(active).toBeDefined();
    expect(active?.x).toBeCloseTo(112.5);
    expect(active?.y).toBeCloseTo(192.5);
    expect(active?.size).toBeGreaterThan(4); // smoke expands
    expect(pool.skids[0].y1).toBeCloseTo(45);
    expect(pool.skids[0].alpha).toBeLessThan(0.6);

    pool.update(100, 0.5);
    expect(pool.particles.filter((p) => p.active)).toHaveLength(0);

    // Exhaust capacity safely without growing pool array
    for (let i = 0; i < MAX_PARTICLES + 15; i++) {
      pool.spawnParticle(0, 0, 1, 1, 1, 2, '#FFF', 1, 'spark');
    }
    expect(pool.particles).toHaveLength(MAX_PARTICLES);
    expect(pool.spawnParticle(0, 0, 1, 1, 1, 2, '#FFF', 1, 'spark')).toBe(false);

    pool.reset();
    expect(pool.particles.filter((p) => p.active)).toHaveLength(0);
    expect(pool.skids.every((s) => s.alpha === 0)).toBe(true);
  });

  it('seeds, resizes, and wraps rain drops across viewport dimensions', () => {
    const pool = new EffectsPool();
    pool.resizeRainDrops(0, 0, 1280, 720);
    expect(pool.rainDrops).toHaveLength(65);

    pool.rainDrops[0] = { x: 640, y: 715, len: 14, speed: 900 };
    pool.updateRain(1.0, 1280, 720, 0.1);
    expect(pool.rainDrops[0].y).toBe(-20);

    pool.resizeRainDrops(1280, 720, 640, 360);
    for (const d of pool.rainDrops) {
      expect(d.x).toBeGreaterThanOrEqual(0);
      expect(d.x).toBeLessThanOrEqual(640 + 180);
    }
  });
});

describe('TrafficWorld spawning and AI', () => {
  it('computes lane offsets and keeps seeded multiplayer traffic spawning deterministic', () => {
    expect(laneToOffset(0)).toBe(-0.75);
    expect(laneToOffset(3)).toBe(0.75);
    expect(clampTrafficOffset(-1.5)).toBe(-0.86);
    expect(clampTrafficOffset(1.5)).toBe(0.86);

    const worldA = new TrafficWorld();
    const worldB = new TrafficWorld();
    const rngA = createRng(987654);
    const rngB = createRng(987654);

    for (let i = 0; i < 6; i++) {
      worldA.spawnTrafficCar({
        isRival: false,
        height: 720,
        playerXOffset: 0.25,
        playerSpeedKmh: 200,
        isMultiplayer: true,
        isPlaying: true,
        antiCampTimer: 0,
        rng: rngA,
      });
      worldB.spawnTrafficCar({
        isRival: false,
        height: 720,
        playerXOffset: 0.25,
        playerSpeedKmh: 200,
        isMultiplayer: true,
        isPlaying: true,
        antiCampTimer: 0,
        rng: rngB,
      });
    }

    expect(worldA.traffic).toEqual(worldB.traffic);
  });

  it('guarantees at least one open lane when 3 cars occupy a spawn band', () => {
    const world = new TrafficWorld();
    const rng = createRng(12345);
    for (const lane of [0, 1, 2]) {
      const res = world.spawnTrafficCar({
        isRival: false,
        forcedXOffset: laneToOffset(lane),
        height: 720,
        playerXOffset: 0.75,
        playerSpeedKmh: 180,
        isMultiplayer: false,
        isPlaying: true,
        antiCampTimer: 0,
        rng,
      });
      expect(res.spawned).toBe(true);
    }

    // 4th lane in the same -110 spawn band must be blocked to preserve an escape gap
    const blockedRes = world.spawnTrafficCar({
      isRival: false,
      forcedXOffset: laneToOffset(3),
      height: 720,
      playerXOffset: 0.75,
      playerSpeedKmh: 180,
      isMultiplayer: false,
      isPlaying: true,
      antiCampTimer: 0,
      rng,
    });
    expect(blockedRes.spawned).toBe(false);
  });

  it('transitions rival AI from approaching -> stalking -> ramming -> spun_out removal', () => {
    const world = new TrafficWorld();
    const rng = createRng(42);
    const spawned = world.spawnTrafficCar({
      isRival: true,
      height: 720,
      playerXOffset: 0.25,
      playerSpeedKmh: 200,
      isMultiplayer: false,
      isPlaying: true,
      antiCampTimer: 0,
      rng,
    });
    expect(spawned.spawned).toBe(true);
    expect(spawned.calloutText).toBe('RIVAL INTERCEPTOR INBOUND');

    const rival = world.traffic[0];
    expect(rival.rivalState).toBe('approaching');

    const stepCtx = {
      scrollFactor: 3.85,
      dt: 0.5,
      height: 720,
      roadHalf: 240,
      playerXOffset: 0.25,
      playerSpeedKmh: 200,
      playerY: 550,
      rng,
      getRoadCenterX: () => 640,
    };

    // Expire telegraph and let rival overtake to stalking zone
    for (let i = 0; i < 6; i++) {
      world.stepTrafficCarMotion(rival, stepCtx);
    }
    expect(rival.rivalState).toBe('stalking');

    // Stalk until ramming telegraph fires (1.2s telegraph expires in 3 steps of 0.5s)
    for (let i = 0; i < 3; i++) {
      world.stepTrafficCarMotion(rival, stepCtx);
    }
    expect(rival.rivalState).toBe('ramming');

    // Spun-out rival slides off screen and signals removal
    rival.rivalState = 'spun_out';
    rival.spinVel = 12;
    let status: 'active' | 'spun_out_removed' = 'active';
    for (let i = 0; i < 10; i++) {
      status = world.stepTrafficCarMotion(rival, stepCtx);
      if (status === 'spun_out_removed') break;
    }
    expect(status).toBe('spun_out_removed');
  });

  it('applies ahead-vehicle braking and brakeFlash when following slower traffic', () => {
    const world = new TrafficWorld();
    const rng = createRng(77);
    world.spawnTrafficCar({
      isRival: false,
      customY: 80,
      forcedXOffset: -0.25,
      height: 720,
      playerXOffset: 0.25,
      playerSpeedKmh: 200,
      isMultiplayer: false,
      isPlaying: true,
      antiCampTimer: 0,
      rng,
    });
    world.spawnTrafficCar({
      isRival: false,
      customY: 240,
      forcedXOffset: -0.25,
      height: 720,
      playerXOffset: 0.25,
      playerSpeedKmh: 200,
      isMultiplayer: false,
      isPlaying: true,
      antiCampTimer: 0,
      rng,
    });

    const lead = world.traffic[0];
    const follower = world.traffic[1];
    lead.speedKmh = 90;
    lead.baseSpeedKmh = 90;
    follower.y = 170; // 90px behind lead (170 - 80 = 90 < 115px threshold)
    follower.speedKmh = 160;
    follower.baseSpeedKmh = 160;

    world.stepTrafficCarMotion(follower, {
      scrollFactor: 3.85,
      dt: 0.016,
      height: 720,
      roadHalf: 240,
      playerXOffset: 0.25,
      playerSpeedKmh: 200,
      playerY: 550,
      rng,
      getRoadCenterX: () => 640,
    });

    expect(follower.speedKmh).toBeLessThanOrEqual(85);
    expect(follower.brakeFlash).toBeGreaterThan(0);
  });
});
