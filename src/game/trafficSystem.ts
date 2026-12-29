import { getHardcoreAwareMaxArmor } from './progression';
import { SEDAN_COLORS, SPORT_COLORS } from './renderer';
import type {
  BiomeId,
  PickupKind,
  RoadHazard,
  RoadPickup,
  SceneryProp,
  SoloGameMode,
  TrafficCar,
  TrafficKind,
} from './types';

export const BIOME_ORDER: BiomeId[] = ['canyon', 'pine', 'coast', 'industrial'];

export function laneToOffset(lane: number): number {
  return -0.75 + lane * 0.5;
}

export function clampTrafficOffset(offset: number): number {
  return Math.max(-0.86, Math.min(0.86, offset));
}

export interface SpawnTrafficParams {
  isRival: boolean;
  customY?: number;
  forcedXOffset?: number;
  height: number;
  playerXOffset: number;
  playerSpeedKmh: number;
  isMultiplayer: boolean;
  isPlaying: boolean;
  antiCampTimer: number;
  rng: () => number;
}

export interface StepTrafficMotionParams {
  scrollFactor: number;
  dt: number;
  height: number;
  roadHalf: number;
  playerXOffset: number;
  playerSpeedKmh: number;
  playerY: number;
  rng: () => number;
  getRoadCenterX: (screenY: number) => number;
  onSpunOutSmoke?: (x: number, y: number) => void;
}

export class TrafficWorld {
  public traffic: TrafficCar[] = [];
  public pickups: RoadPickup[] = [];
  public hazards: RoadHazard[] = [];
  public scenery: SceneryProp[] = [];
  private nextEntityId = 1;

  public clearDynamic(): void {
    this.traffic = [];
    this.pickups = [];
    this.hazards = [];
  }

  public seedInitialScenery(
    width: number,
    height: number,
    biome: BiomeId,
    entityScale: number,
    rng: () => number
  ): void {
    this.scenery = [];
    for (let y = -80; y < height + 100; y += 95) {
      this.spawnSceneryRow(y, width, biome, entityScale, rng);
    }
  }

  public spawnSceneryRow(
    y: number,
    width: number,
    biome: BiomeId,
    entityScale: number,
    rng: () => number
  ): void {
    for (const side of [-1, 1] as const) {
      if (rng() < 0.72) {
        let kind: SceneryProp['kind'] = 'rock';
        if (biome === 'canyon') {
          kind = rng() < 0.55 ? 'cactus' : 'rock';
        } else if (biome === 'pine') {
          kind = rng() < 0.8 ? 'pine' : 'rock';
        } else if (biome === 'coast') {
          kind = rng() < 0.55 ? 'lamp' : 'palm';
        } else {
          kind = rng() < 0.65 ? 'pylon' : 'lamp';
        }
        const edgeSpread =
          width < 640 ? 22 + rng() * 48 : 38 + rng() * Math.max(80, width * 0.22);
        this.scenery.push({
          side,
          offsetFromEdge: edgeSpread,
          y: y + (rng() - 0.5) * 40,
          kind,
          scale: (0.78 + rng() * 0.45) * entityScale,
          variant: Math.floor(rng() * 3),
        });
      }
    }
  }

  public updateScenery(
    worldSpeedPx: number,
    dt: number,
    width: number,
    height: number,
    biome: BiomeId,
    entityScale: number,
    rng: () => number
  ): void {
    for (let i = this.scenery.length - 1; i >= 0; i--) {
      this.scenery[i].y += worldSpeedPx * dt;
      if (this.scenery[i].y > height + 120) {
        this.scenery.splice(i, 1);
      }
    }
    let minY = height;
    for (const s of this.scenery) {
      if (s.y < minY) minY = s.y;
    }
    if (minY > -60) {
      this.spawnSceneryRow(minY - 95, width, biome, entityScale, rng);
    }
  }

  public seedAttractTraffic(params: {
    height: number;
    playerXOffset: number;
    playerSpeedKmh: number;
    isMultiplayer: boolean;
    rng: () => number;
  }): void {
    this.traffic = [];
    for (let i = 0; i < 4; i++) {
      this.spawnTrafficCar({
        isRival: false,
        customY: 80 + i * 165,
        height: params.height,
        playerXOffset: params.playerXOffset,
        playerSpeedKmh: params.playerSpeedKmh,
        isMultiplayer: params.isMultiplayer,
        isPlaying: false,
        antiCampTimer: 0,
        rng: params.rng,
      });
    }
  }

  public spawnTrafficCar(params: SpawnTrafficParams): {
    spawned: boolean;
    calloutText?: string;
    calloutTone?: 'crimson';
  } {
    const {
      isRival,
      customY,
      forcedXOffset,
      height,
      playerXOffset,
      playerSpeedKmh,
      isMultiplayer,
      isPlaying,
      antiCampTimer,
      rng,
    } = params;

    // Draw RNG values upfront to keep multiplayer seeds in sync.
    const laneRoll = Math.floor(rng() * 4);
    const rivalDirRoll = isRival ? rng() : 0;
    const kindRoll = isRival ? 0 : rng();
    const paletteRoll = isRival ? 0 : rng();
    const speedRoll = isRival ? 0 : rng();

    let xOffset = laneToOffset(laneRoll);
    let lane = laneRoll;

    if (forcedXOffset !== undefined) {
      xOffset = clampTrafficOffset(forcedXOffset);
      lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
    } else if (!isMultiplayer && isPlaying && customY === undefined && !isRival) {
      const isLingering = antiCampTimer >= 2.0;
      const directTargetChance = isLingering ? 0.7 : 0.22;
      const dividerEdgeChance = isLingering ? 0.2 : 0.28;
      const targetRoll = rng();
      if (targetRoll < directTargetChance) {
        xOffset = clampTrafficOffset(playerXOffset);
        lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
      } else if (targetRoll < directTargetChance + dividerEdgeChance) {
        const dividerAndEdgeOffsets = [-0.86, -0.5, 0.0, 0.5, 0.86];
        xOffset = dividerAndEdgeOffsets[Math.floor(rng() * dividerAndEdgeOffsets.length)];
        lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
      }
    }

    const spawnY = customY ?? (isRival ? height + 110 : -110);
    let bandCount = 0;
    for (const other of this.traffic) {
      if (Math.abs(other.y - spawnY) < 125 && Math.abs(other.xOffset - xOffset) < 0.42) {
        return { spawned: false };
      }
      if (!isRival && Math.abs(other.y - spawnY) < 160 && other.rivalState !== 'spun_out') {
        bandCount += 1;
      }
    }
    // Keep at least one lane open.
    if (!isRival && customY === undefined && bandCount >= 3) {
      return { spawned: false };
    }

    if (isRival) {
      const playerLane = Math.max(0, Math.min(3, Math.round((playerXOffset + 0.75) / 0.5)));
      const targetLane = isMultiplayer
        ? laneRoll
        : playerLane === 0
          ? 1
          : playerLane === 3
            ? 2
            : playerLane + (rivalDirRoll < 0.5 ? -1 : 1);
      this.traffic.push({
        id: this.nextEntityId++,
        kind: 'rival',
        lane: targetLane,
        xOffset: laneToOffset(targetLane),
        targetXOffset: laneToOffset(targetLane),
        y: height + 100,
        width: 32,
        height: 60,
        speedKmh: playerSpeedKmh + 55,
        baseSpeedKmh: playerSpeedKmh + 25,
        color: '#111827',
        accentColor: '#E63946',
        signalDir: 0,
        signalTimer: 0,
        brakeFlash: 0,
        rivalState: 'approaching',
        rivalTelegraph: 1.15,
        spinAngle: 0,
        spinVel: 0,
        nearMissed: false,
        hitFlash: 0,
        passed: false,
      });
      return { spawned: true, calloutText: 'RIVAL INTERCEPTOR INBOUND', calloutTone: 'crimson' };
    }

    let kind: TrafficKind = 'sedan';
    if (kindRoll > 0.76) kind = 'truck';
    else if (kindRoll > 0.48) kind = 'sport';

    const palette =
      kind === 'sport'
        ? SPORT_COLORS[Math.floor(paletteRoll * SPORT_COLORS.length)]
        : SEDAN_COLORS[Math.floor(paletteRoll * SEDAN_COLORS.length)];

    const baseSpeed =
      kind === 'truck'
        ? 88 + speedRoll * 20
        : kind === 'sport'
          ? 142 + speedRoll * 28
          : 108 + speedRoll * 26;

    this.traffic.push({
      id: this.nextEntityId++,
      kind,
      lane,
      xOffset,
      targetXOffset: xOffset,
      y: spawnY,
      width: kind === 'truck' ? 38 : 30,
      height: kind === 'truck' ? 88 : kind === 'sport' ? 56 : 54,
      speedKmh: baseSpeed,
      baseSpeedKmh: baseSpeed,
      color: kind === 'truck' ? '#CBD5E1' : palette.body,
      accentColor: kind === 'truck' ? '#475569' : palette.accent,
      signalDir: 0,
      signalTimer: 0,
      brakeFlash: 0,
      rivalState: 'approaching',
      rivalTelegraph: 0,
      spinAngle: 0,
      spinVel: 0,
      nearMissed: false,
      hitFlash: 0,
      passed: false,
    });
    return { spawned: true };
  }

  public spawnBossInterceptor(params: {
    height: number;
    playerXOffset: number;
    playerSpeedKmh: number;
    gameMode: SoloGameMode;
  }): { calloutText: string; calloutTone: 'crimson' } {
    const lane = params.playerXOffset >= 0 ? 1 : 2;
    const xOffset = laneToOffset(lane);
    const maxHp = params.gameMode === 'hardcore' ? 2 : 3;
    this.traffic.push({
      id: this.nextEntityId++,
      kind: 'boss',
      lane,
      xOffset,
      targetXOffset: xOffset,
      y: params.height + 120,
      width: 40,
      height: 74,
      speedKmh: params.playerSpeedKmh + 70,
      baseSpeedKmh: params.playerSpeedKmh + 22,
      color: '#090D16',
      accentColor: '#F59E0B',
      signalDir: 0,
      signalTimer: 0,
      brakeFlash: 0,
      rivalState: 'approaching',
      rivalTelegraph: 1.4,
      bossHp: maxHp,
      bossMaxHp: maxHp,
      spinAngle: 0,
      spinVel: 0,
      nearMissed: false,
      hitFlash: 0,
      passed: false,
    });
    return { calloutText: 'CHIEF INTERCEPTOR PURSUIT!', calloutTone: 'crimson' };
  }

  public spawnOncomingCar(params: {
    playerXOffset: number;
    isMultiplayer: boolean;
    isPlaying: boolean;
    rng: () => number;
  }): { calloutText: string; calloutTone: 'crimson' } {
    const lane = params.rng() < 0.5 ? 0 : 3;
    const xOffset =
      !params.isMultiplayer && params.isPlaying && Math.abs(params.playerXOffset) >= 0.72
        ? Math.sign(params.playerXOffset) * 0.86
        : laneToOffset(lane);
    const resolvedLane = xOffset < 0 ? 0 : 3;
    this.traffic.push({
      id: this.nextEntityId++,
      kind: 'oncoming',
      lane: resolvedLane,
      xOffset,
      targetXOffset: xOffset,
      y: -140,
      width: 31,
      height: 58,
      speedKmh: 115,
      baseSpeedKmh: 115,
      color: '#1E293B',
      accentColor: '#EF4444',
      signalDir: 0,
      signalTimer: 0,
      brakeFlash: 0,
      rivalState: 'approaching',
      rivalTelegraph: 0.95,
      spinAngle: 0,
      spinVel: 0,
      nearMissed: false,
      hitFlash: 0,
      passed: false,
    });
    return { calloutText: 'ONCOMING SIREN AHEAD', calloutTone: 'crimson' };
  }

  public spawnPickup(params: {
    armor: number;
    baseMaxArmor: number;
    gameMode: SoloGameMode;
    rng: () => number;
  }): void {
    const lane = Math.floor(params.rng() * 4);
    const repairRoll = params.rng();
    const bobRoll = params.rng();
    const maxArm = getHardcoreAwareMaxArmor(params.baseMaxArmor, params.gameMode);
    const kind: PickupKind =
      params.armor < maxArm && repairRoll < 0.34 ? 'repair' : 'nitro';
    this.pickups.push({
      id: this.nextEntityId++,
      kind,
      xOffset: laneToOffset(lane),
      y: -70,
      bobPhase: bobRoll * Math.PI * 2,
      collected: false,
    });
  }

  public spawnHazard(params: { sector: number; rng: () => number }): void {
    const lane = Math.floor(params.rng() * 4);
    const roll = params.rng();
    const kind = params.sector >= 2 && roll > 0.68 ? 'roadblock' : roll < 0.5 ? 'oil' : 'cones';
    const xOffset =
      kind === 'roadblock'
        ? lane <= 1
          ? -0.5
          : 0.5
        : laneToOffset(lane);
    this.hazards.push({
      id: this.nextEntityId++,
      kind,
      xOffset,
      y: -90,
      width: kind === 'roadblock' ? 86 : kind === 'oil' ? 44 : 36,
      height: kind === 'roadblock' ? 24 : kind === 'oil' ? 54 : 32,
      triggered: false,
    });
  }

  public stepAttractTraffic(playerSpeedKmh: number, scrollFactor: number, dt: number, height: number): void {
    for (let i = this.traffic.length - 1; i >= 0; i--) {
      const c = this.traffic[i];
      const relSpeed = (playerSpeedKmh - c.speedKmh) * scrollFactor;
      c.y += relSpeed * dt;
      if (c.y > height + 140 || c.y < -360) {
        this.traffic.splice(i, 1);
      }
    }
  }

  public stepTrafficCarMotion(car: TrafficCar, params: StepTrafficMotionParams): 'spun_out_removed' | 'active' {
    const { scrollFactor, dt, height, roadHalf, playerXOffset, playerSpeedKmh, playerY, rng } = params;

    if (car.hitFlash > 0) car.hitFlash = Math.max(0, car.hitFlash - dt);
    if (car.brakeFlash > 0) car.brakeFlash = Math.max(0, car.brakeFlash - dt);

    if ((car.kind === 'rival' || car.kind === 'boss') && car.rivalState === 'spun_out') {
      car.spinAngle += car.spinVel * dt;
      car.xOffset += (car.spinVel > 0 ? 0.9 : -0.9) * dt;
      car.y += playerSpeedKmh * scrollFactor * dt;
      if (Math.random() < 0.65 && params.onSpunOutSmoke) {
        const cx = params.getRoadCenterX(car.y) + car.xOffset * roadHalf;
        params.onSpunOutSmoke(cx, car.y);
      }
      if (car.y > height + 160 || Math.abs(car.xOffset) > 1.35) {
        return 'spun_out_removed';
      }
      return 'active';
    }

    if (car.kind === 'oncoming') {
      if (car.rivalTelegraph > 0) {
        car.rivalTelegraph -= dt;
      } else {
        const oncomingRelPx = (playerSpeedKmh + car.speedKmh) * scrollFactor;
        car.y += oncomingRelPx * dt;
      }
    } else if (car.kind === 'rival' || car.kind === 'boss') {
      if (car.rivalState === 'approaching') {
        car.rivalTelegraph -= dt;
        if (car.rivalTelegraph <= 0) {
          car.speedKmh = playerSpeedKmh + 62;
          const relSpeed = (playerSpeedKmh - car.speedKmh) * scrollFactor;
          car.y += relSpeed * dt;
          const targetY = car.kind === 'boss' ? playerY - 105 : playerY - 40;
          if (car.y <= targetY) {
            car.rivalState = 'stalking';
            car.rivalTelegraph = car.kind === 'boss' ? 1.5 : 1.2;
          }
        }
      } else if (car.rivalState === 'stalking') {
        const targetY = car.kind === 'boss' ? playerY - 115 : playerY - 58;
        car.y += (targetY - car.y) * dt * 2.5;
        car.speedKmh = playerSpeedKmh;
        car.rivalTelegraph -= dt;
        if (car.rivalTelegraph < 0.65) {
          car.signalDir = playerXOffset > car.xOffset ? 1 : -1;
        }
        if (car.rivalTelegraph <= 0) {
          car.rivalState = 'ramming';
          car.targetXOffset = Math.max(-0.82, Math.min(0.82, playerXOffset));
          car.rivalTelegraph = car.kind === 'boss' ? 1.0 : 0.9;
        }
      } else if (car.rivalState === 'ramming') {
        car.xOffset +=
          (car.targetXOffset - car.xOffset) * Math.min(1, dt * (car.kind === 'boss' ? 3.5 : 4.2));
        car.y += (playerSpeedKmh - (playerSpeedKmh - 26)) * scrollFactor * dt;
        car.rivalTelegraph -= dt;
        if (car.rivalTelegraph <= 0) {
          car.rivalState = 'stalking';
          car.signalDir = 0;
          car.rivalTelegraph = car.kind === 'boss' ? 1.4 : 1.5;
        }
      }
    } else {
      if (
        car.kind === 'sport' &&
        car.signalDir === 0 &&
        car.y > 40 &&
        car.y < playerY - 130 &&
        rng() < 0.25 * dt
      ) {
        const dir = car.lane === 0 ? 1 : car.lane === 3 ? -1 : rng() < 0.5 ? -1 : 1;
        const nextLane = car.lane + dir;
        const nextOff = laneToOffset(nextLane);
        const blocked = this.traffic.some(
          (o) => o.id !== car.id && Math.abs(o.xOffset - nextOff) < 0.38 && Math.abs(o.y - car.y) < 120
        );
        if (!blocked) {
          car.signalDir = dir as -1 | 1;
          car.signalTimer = 0.85;
          car.lane = nextLane;
          car.targetXOffset = nextOff;
        }
      }

      if (car.signalDir !== 0) {
        car.signalTimer -= dt;
        if (car.signalTimer <= 0) {
          car.xOffset += (car.targetXOffset - car.xOffset) * Math.min(1, dt * 4.5);
          if (Math.abs(car.targetXOffset - car.xOffset) < 0.02) {
            car.xOffset = car.targetXOffset;
            car.signalDir = 0;
          }
        }
      }

      car.speedKmh += (car.baseSpeedKmh - car.speedKmh) * dt * 2;
      for (const ahead of this.traffic) {
        if (
          ahead.id !== car.id &&
          ahead.kind !== 'oncoming' &&
          Math.abs(ahead.xOffset - car.xOffset) < 0.36 &&
          ahead.y < car.y &&
          car.y - ahead.y < 115
        ) {
          car.speedKmh = Math.min(car.speedKmh, ahead.speedKmh - 5);
          car.brakeFlash = 0.25;
        }
      }

      const relSpeedPx = (playerSpeedKmh - car.speedKmh) * scrollFactor;
      car.y += relSpeedPx * dt;
    }

    return 'active';
  }
}
