import { ArcadeAudio } from './audio';
import { EffectsPool } from './effectsPool';
import {
  BIOME_ORDER,
  TrafficWorld,
  clampTrafficOffset,
} from './trafficSystem';
import {
  BiomeId,
  CAR_SPECS,
  CarCustomization,
  CarSpec,
  CarSpecId,
  CarUpgrades,
  DEFAULT_CAR_UPGRADES,
  GameStatus,
  GhostReplay,
  GhostSample,
  HudSnapshot,
  InputState,
  RemoteRacer,
  SoloGameMode,
  TimeOfDay,
  TrafficCar,
  WeatherKind,
  computeUpgradedSpec,
  getCarSpec,
  getEffectiveMaxSpeedKmh,
  sanitizeCustomization,
  sanitizeUpgrades,
} from './types';
import {
  MAX_GHOST_SAMPLES,
  finalizeGhostSamples,
  recordGhostSample,
} from './progression';
import {
  BIOMES,
  SmoothedRemoteRacer,
  renderGameFrame,
} from './renderer';

const HIGH_SCORE_KEY = 'redline_runner_highscore_v1';
const SECTOR_LENGTH_KM = 1.15;

function createSeededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RunSummary {
  carSpec: CarSpecId;
  gameMode: SoloGameMode;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMissCount: number;
  takedowns: number;
  bossesDefeated: number;
  isMultiplayer: boolean;
  wrecked: boolean;
  customization: CarCustomization;
  ghostSamples: GhostSample[];
}

export class GameEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private audio: ArcadeAudio;
  private onHudUpdate: (snapshot: HudSnapshot) => void;
  private onRunEnd?: (summary: RunSummary) => void;
  private onTelemetry?: (data: {
    xOffset: number;
    distanceKm: number;
    speedKmh: number;
    score: number;
    armor: number;
    isNitroActive: boolean;
    nearMissCount: number;
    takedowns: number;
    peakSpeedKmh: number;
    sector: number;
    finished: boolean;
    wrecked: boolean;
  }) => void;

  private width = 1280;
  private height = 720;
  private dpr = 1;

  private rafId: number | null = null;
  private lastTimestamp = 0;
  private hudSyncTimer = 0;
  private telemetrySyncTimer = 0;

  private status: GameStatus = 'TITLE';
  private gameMode: SoloGameMode = 'classic';
  private carSpec: CarSpec = CAR_SPECS[0];
  private effectiveSpec = computeUpgradedSpec(CAR_SPECS[0], DEFAULT_CAR_UPGRADES);
  private customization: CarCustomization = CAR_SPECS[0].defaultCustomization;
  private upgrades: CarUpgrades = { ...DEFAULT_CAR_UPGRADES };
  private autoAccelerate = false;
  private mobileMode = false;
  private hapticsEnabled = true;
  private raceElapsed = 0;

  private rng: () => number = Math.random;
  private isMultiplayer = false;
  private selfUserId: number | null = null;
  private remoteRacers: SmoothedRemoteRacer[] = [];

  // Ghost rival state
  private ghostEnabled = false;
  private ghostReplay: GhostReplay | null = null;
  private lastGhostSampleIdx = 0;
  private recordedGhostSamples: GhostSample[] = [];
  private ghostSampleTimer = 0;
  private ghostSampleInterval = 0.25;

  // Player state
  private playerXOffset = 0.25;
  private playerVx = 0;
  private playerYaw = 0;
  private playerSpeedKmh = 160;
  private playerNitro = 100;
  private isNitroActive = false;
  private wasNitroActive = false;
  private armor = 3;
  private invulnTimer = 0;
  private playerHitFlash = 0;
  private oilSlipTimer = 0;
  private playerSquash = 0;

  // Road, weather & lighting state
  private worldDistancePx = 0;
  private distanceKm = 0;
  private curveCurrent = 0;
  private curveTarget = 0;
  private curvePhaseTimer = 2.5;
  private hitstopTimer = 0;
  private shakeMag = 0;
  private globalTime = 0;
  private nightBlend = 0;
  private duskBlend = 0;
  private rainBlend = 0;
  private dustBlend = 0;

  // Progression & score
  private score = 0;
  private highScore = 0;
  private persistLocalHighScore = true;
  private isNewBest = false;
  private timeLeft = 45;
  private sector = 1;
  private nextCheckpointKm = SECTOR_LENGTH_KM;
  private combo = 1;
  private comboDecayTimer = 0;
  private comboMaxDuration = 4.0;
  private nearMissCount = 0;
  private takedowns = 0;
  private bossesDefeated = 0;
  private lastBossSector = 0;
  private peakSpeedKmh = 0;
  private wallScrapeTimer = 0;
  private wallScrapeWarned = false;
  private antiCampTimer = 0;
  private antiCampDispatchCooldown = 0;
  private lastCampAnchorX = 0;
  private passiveScoreIdleTimer = 0;
  private lastScoreAnchorX = 0;
  private idleScoreWarned = false;

  private sectorBanner: string | null = null;
  private sectorBannerTimer = 0;
  private calloutText: string | null = null;
  private calloutTone: 'amber' | 'crimson' | 'emerald' = 'amber';
  private calloutTimer = 0;

  // Modular entity world & effects pools
  private world = new TrafficWorld();
  private effects = new EffectsPool();

  private trafficSpawnTimer = 0.4;
  private pickupSpawnTimer = 3.2;
  private hazardSpawnTimer = 4.5;
  private rivalSpawnTimer = 9.0;
  private oncomingSpawnTimer = 11.0;
  private prevWheelPos: { lx: number; ly: number; rx: number; ry: number } | null = null;

  private input: InputState = {
    left: false,
    right: false,
    up: false,
    down: false,
    nitro: false,
    tiltSteer: 0,
  };

  constructor(
    canvas: HTMLCanvasElement,
    audio: ArcadeAudio,
    onHudUpdate: (snapshot: HudSnapshot) => void,
    options?: {
      onRunEnd?: (summary: RunSummary) => void;
      onTelemetry?: GameEngine['onTelemetry'];
    }
  ) {
    this.canvas = canvas;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new Error('Could not acquire 2D canvas context');
    }
    this.ctx = context;
    this.audio = audio;
    this.onHudUpdate = onHudUpdate;
    this.onRunEnd = options?.onRunEnd;
    this.onTelemetry = options?.onTelemetry;

    try {
      const saved = localStorage.getItem(HIGH_SCORE_KEY);
      if (saved) {
        this.highScore = Math.max(0, parseInt(saved, 10) || 0);
      }
    } catch {
      this.highScore = 0;
    }

    this.resize();
    this.world.seedInitialScenery(
      this.width,
      this.height,
      this.getCurrentBiome(),
      this.getEntityScale(),
      this.rng
    );
    this.seedAttractTraffic();
    this.emitHudSnapshot();
  }

  public setAutoAccelerate(enabled: boolean): void {
    this.autoAccelerate = enabled;
  }

  public setMobileMode(enabled: boolean): void {
    this.mobileMode = enabled;
  }

  public setHapticsEnabled(enabled: boolean): void {
    this.hapticsEnabled = enabled;
  }

  private triggerHaptic(pattern: number | number[]): void {
    if (!this.mobileMode || !this.hapticsEnabled) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // ignore unsupported vibration contexts
    }
  }

  public setGhostState(enabled: boolean, replay: GhostReplay | null): void {
    this.ghostEnabled = enabled;
    this.ghostReplay = replay;
    this.lastGhostSampleIdx = 0;
    this.emitHudSnapshot();
  }

  public setCarSpec(specId: CarSpecId, custom?: CarCustomization, upgrades?: CarUpgrades): void {
    const found = getCarSpec(specId);
    this.carSpec = found;
    this.customization = custom
      ? sanitizeCustomization(custom, found.defaultCustomization)
      : found.defaultCustomization;
    if (upgrades !== undefined) {
      this.upgrades = sanitizeUpgrades(upgrades);
    }
    this.effectiveSpec = computeUpgradedSpec(this.carSpec, this.upgrades);
  }

  public setCarCustomization(custom: CarCustomization): void {
    this.customization = sanitizeCustomization(custom, this.carSpec.defaultCustomization);
  }

  public setCarUpgrades(upgrades: CarUpgrades): void {
    this.upgrades = sanitizeUpgrades(upgrades);
    this.effectiveSpec = computeUpgradedSpec(this.carSpec, this.upgrades);
  }

  public startLoop(): void {
    if (this.rafId !== null) return;
    this.lastTimestamp = performance.now();
    const tick = (now: number) => {
      const rawDt = (now - this.lastTimestamp) / 1000;
      this.lastTimestamp = now;
      const dt = Math.min(Math.max(rawDt, 0.001), 0.05);

      this.update(dt);
      this.render();

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.audio.updateContinuous(false, 0, false, 0);
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    const prevW = this.width;
    const prevH = this.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(320, w);
    this.height = Math.max(320, h);
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    this.effects.resizeRainDrops(prevW, prevH, this.width, this.height);
  }

  public setInput(partial: Partial<InputState>): void {
    Object.assign(this.input, partial);
  }

  public clearInputs(): void {
    this.input.left = false;
    this.input.right = false;
    this.input.up = false;
    this.input.down = false;
    this.input.nitro = false;
    this.input.tiltSteer = 0;
  }

  public setHighScore(score: number): void {
    const clean = Math.max(0, Math.floor(Number(score) || 0));
    this.highScore = clean;
    this.emitHudSnapshot();
  }

  public setPersistLocalHighScore(enabled: boolean): void {
    this.persistLocalHighScore = enabled;
  }

  public loadLocalHighScore(): void {
    try {
      const saved = localStorage.getItem(HIGH_SCORE_KEY);
      this.highScore = saved ? Math.max(0, parseInt(saved, 10) || 0) : 0;
    } catch {
      this.highScore = 0;
    }
    this.emitHudSnapshot();
  }

  public startNewGame(
    specId?: CarSpecId,
    custom?: CarCustomization,
    mode: SoloGameMode = 'classic',
    upgrades?: CarUpgrades
  ): void {
    this.isMultiplayer = false;
    this.gameMode = mode;
    this.selfUserId = null;
    this.remoteRacers = [];
    this.rng = Math.random;
    this.beginRace(specId, 0.25, custom, upgrades);
  }

  public startMultiplayerRace(
    specId: CarSpecId,
    trackSeed: number,
    selfUserId: number,
    initialOffset: number,
    racers: RemoteRacer[],
    custom?: CarCustomization,
    upgrades?: CarUpgrades,
    mode: SoloGameMode = 'classic'
  ): void {
    this.isMultiplayer = true;
    this.gameMode = mode;
    this.selfUserId = selfUserId;
    this.rng = createSeededRng(trackSeed);
    this.remoteRacers = racers
      .filter((r) => r.userId !== selfUserId)
      .map((r) => ({
        ...r,
        renderXOffset: r.xOffset,
        renderDistanceKm: r.distanceKm,
      }));
    this.beginRace(specId, initialOffset, custom, upgrades);
  }

  public updateRemoteRacers(racers: RemoteRacer[]): void {
    if (!this.isMultiplayer || this.selfUserId === null) return;
    const nextList: SmoothedRemoteRacer[] = [];
    for (const r of racers) {
      if (r.userId === this.selfUserId) continue;
      const prev = this.remoteRacers.find((p) => p.userId === r.userId);
      nextList.push({
        ...r,
        customization: r.customization ?? prev?.customization,
        upgrades: r.upgrades ?? prev?.upgrades,
        renderXOffset: prev ? prev.renderXOffset : r.xOffset,
        renderDistanceKm: prev ? prev.renderDistanceKm : r.distanceKm,
      });
    }
    this.remoteRacers = nextList;
  }

  public concludeMultiplayerRace(): void {
    if (!this.isMultiplayer) return;
    this.status = 'GAME_OVER';
    this.clearInputs();
    this.audio.updateContinuous(false, 0, false, 0);
    this.emitHudSnapshot();
  }

  private beginRace(
    specId: CarSpecId | undefined,
    startOffset: number,
    custom?: CarCustomization,
    upgrades?: CarUpgrades
  ): void {
    if (specId) {
      this.setCarSpec(specId, custom, upgrades);
    } else {
      if (custom) this.setCarCustomization(custom);
      if (upgrades) this.setCarUpgrades(upgrades);
    }
    this.audio.unlock();
    this.audio.playUiTick();

    this.status = 'PLAYING';
    this.raceElapsed = 0;
    this.lastGhostSampleIdx = 0;
    this.playerXOffset = startOffset;
    this.playerVx = 0;
    this.playerYaw = 0;

    // Mobile starts at a calmer, crisp speed and ramps smoothly
    this.playerSpeedKmh = this.mobileMode
      ? Math.max(105, Math.round(this.effectiveSpec.cruiseSpeedKmh * 0.72))
      : this.effectiveSpec.cruiseSpeedKmh + 25;

    this.playerNitro = 100;
    this.isNitroActive = false;
    this.wasNitroActive = false;
    this.armor = this.gameMode === 'hardcore' ? 1 : this.effectiveSpec.maxArmor;
    this.invulnTimer = 0;
    this.playerHitFlash = 0;
    this.oilSlipTimer = 0;
    this.playerSquash = 0;

    this.worldDistancePx = 0;
    this.distanceKm = 0;
    this.curveCurrent = 0;
    this.curveTarget = 0;
    this.curvePhaseTimer = 2.0;
    this.hitstopTimer = 0;
    this.shakeMag = 0;
    this.nightBlend = 0;
    this.duskBlend = 0;
    this.rainBlend = 0;
    this.dustBlend = 0;

    this.score = 0;
    this.isNewBest = false;
    this.timeLeft = this.gameMode === 'blitz' ? 35 : this.gameMode === 'hardcore' ? 40 : 45;
    this.sector = 1;
    this.nextCheckpointKm = SECTOR_LENGTH_KM;
    this.combo = 1;
    this.comboDecayTimer = 0;
    this.comboMaxDuration = 4.0;
    this.nearMissCount = 0;
    this.takedowns = 0;
    this.bossesDefeated = 0;
    this.lastBossSector = 0;
    this.peakSpeedKmh = Math.round(this.playerSpeedKmh);
    this.wallScrapeTimer = 0;
    this.wallScrapeWarned = false;
    this.antiCampTimer = 0;
    this.antiCampDispatchCooldown = 0;
    this.lastCampAnchorX = startOffset;
    this.passiveScoreIdleTimer = 0;
    this.lastScoreAnchorX = startOffset;
    this.idleScoreWarned = false;

    this.recordedGhostSamples = [{ t: 0, d: 0, x: Number(startOffset.toFixed(3)) }];
    this.ghostSampleTimer = 0;
    this.ghostSampleInterval = 0.25;

    this.sectorBanner = `SECTOR 1 · ${BIOMES.canyon.label.toUpperCase()}`;
    this.sectorBannerTimer = 2.4;
    this.calloutText = null;
    this.calloutTimer = 0;

    this.world.clearDynamic();
    this.prevWheelPos = null;
    this.effects.reset();

    this.trafficSpawnTimer = this.mobileMode ? 0.95 : 0.6;
    this.pickupSpawnTimer = 3.5;
    this.hazardSpawnTimer = this.gameMode === 'hardcore' ? 3.5 : 5.0;
    this.rivalSpawnTimer = this.gameMode === 'hardcore' ? 6.5 : 10.5;
    this.oncomingSpawnTimer = 9.0;
    this.telemetrySyncTimer = 0;

    this.world.seedInitialScenery(
      this.width,
      this.height,
      this.getCurrentBiome(),
      this.getEntityScale(),
      this.rng
    );
    this.spawnTrafficCar(false, -140);
    this.spawnTrafficCar(false, -380);
    this.emitHudSnapshot();
  }

  public pauseGame(): void {
    if (this.status !== 'PLAYING' || this.isMultiplayer) return;
    this.status = 'PAUSED';
    this.clearInputs();
    this.audio.updateContinuous(false, 0, false, 0);
    this.audio.playUiTick();
    this.emitHudSnapshot();
  }

  public resumeGame(): void {
    if (this.status !== 'PAUSED') return;
    this.status = 'PLAYING';
    this.audio.unlock();
    this.audio.playUiTick();
    this.emitHudSnapshot();
  }

  public returnToTitle(): void {
    this.status = 'TITLE';
    this.isMultiplayer = false;
    this.selfUserId = null;
    this.remoteRacers = [];
    this.rng = Math.random;
    this.clearInputs();
    this.audio.updateContinuous(false, 0, false, 0);
    this.world.clearDynamic();
    this.seedAttractTraffic();
    this.emitHudSnapshot();
  }

  public getStatus(): GameStatus {
    return this.status;
  }

  // Responsive road & entity scaling for mobile screens.
  private getRoadHalfWidth(): number {
    if (this.width < 640) {
      return Math.min(200, Math.max(114, this.width * 0.355));
    }
    return Math.min(255, Math.max(158, this.width * 0.215));
  }

  private getEntityScale(): number {
    const roadHalf = this.getRoadHalfWidth();
    return Math.min(1.0, Math.max(0.72, roadHalf / 165));
  }

  private getWorldScrollFactor(): number {
    if (!this.mobileMode) return 3.85;
    // Scale vertical scroll speed to screen height on mobile.
    const heightRatio = Math.min(1.0, Math.max(0.76, this.height / 760));
    return 2.95 * heightRatio;
  }

  private getRoadCenterX(screenY: number): number {
    const norm = Math.max(0, Math.min(1, (this.height - screenY) / this.height));
    const maxOffset = this.width < 640 ? Math.min(54, this.width * 0.12) : Math.min(170, this.width * 0.14);
    return this.width * 0.5 + Math.pow(norm, 1.75) * this.curveCurrent * maxOffset;
  }

  private getCurrentBiome(): BiomeId {
    return BIOME_ORDER[(this.sector - 1) % BIOME_ORDER.length];
  }

  private getCurrentTimeOfDay(): TimeOfDay {
    if (this.status === 'TITLE') return 'day';
    const cycle = (this.sector - 1) % 3;
    if (cycle === 1) return 'dusk';
    if (cycle === 2) return 'night';
    return 'day';
  }

  private getCurrentWeather(): WeatherKind {
    if (this.status === 'TITLE') return 'clear';
    const cycle = (this.sector - 1) % 6;
    if (cycle === 1 || cycle === 5) return 'rain';
    if (cycle === 3) return 'dust';
    return 'clear';
  }

  private seedAttractTraffic(): void {
    this.world.seedAttractTraffic({
      height: this.height,
      playerXOffset: this.playerXOffset,
      playerSpeedKmh: this.playerSpeedKmh,
      isMultiplayer: this.isMultiplayer,
      rng: this.rng,
    });
  }

  private update(dt: number): void {
    this.globalTime += dt;

    if (this.isMultiplayer) {
      for (const r of this.remoteRacers) {
        r.renderXOffset += (r.xOffset - r.renderXOffset) * Math.min(1, dt * 12);
        r.renderDistanceKm += (r.distanceKm - r.renderDistanceKm) * Math.min(1, dt * 12);
      }
    }

    if (this.status === 'PAUSED' || this.status === 'GAME_OVER') {
      this.audio.updateContinuous(false, 0, false, 0);
      return;
    }

    if (this.status === 'MP_WAITING') {
      this.audio.updateContinuous(false, 0, false, 0);
      const worldSpeedPx = 110 * this.getWorldScrollFactor();
      this.worldDistancePx += worldSpeedPx * dt;
      this.world.updateScenery(
        worldSpeedPx,
        dt,
        this.width,
        this.height,
        this.getCurrentBiome(),
        this.getEntityScale(),
        this.rng
      );
      this.effects.update(worldSpeedPx, dt);
      this.hudSyncTimer += dt;
      if (this.hudSyncTimer >= 0.1) {
        this.hudSyncTimer = 0;
        this.emitHudSnapshot();
      }
      return;
    }

    if (this.hitstopTimer > 0) {
      this.hitstopTimer -= dt;
      this.shakeMag = Math.max(0, this.shakeMag - dt * 36);
      return;
    }

    if (this.status === 'TITLE') {
      this.updateAttractMode(dt);
      return;
    }

    this.raceElapsed += dt;
    if (this.invulnTimer > 0) this.invulnTimer = Math.max(0, this.invulnTimer - dt);
    if (this.playerHitFlash > 0) this.playerHitFlash = Math.max(0, this.playerHitFlash - dt);
    if (this.oilSlipTimer > 0) this.oilSlipTimer = Math.max(0, this.oilSlipTimer - dt);
    if (this.sectorBannerTimer > 0) {
      this.sectorBannerTimer = Math.max(0, this.sectorBannerTimer - dt);
      if (this.sectorBannerTimer === 0) this.sectorBanner = null;
    }
    if (this.calloutTimer > 0) {
      this.calloutTimer = Math.max(0, this.calloutTimer - dt);
      if (this.calloutTimer === 0) this.calloutText = null;
    }
    if (this.combo > 1) {
      this.comboDecayTimer -= dt;
      if (this.comboDecayTimer <= 0) {
        this.combo = 1;
        this.comboMaxDuration = 4.0;
      }
    }
    this.shakeMag = Math.max(0, this.shakeMag - dt * 34);
    this.playerSquash *= Math.pow(0.01, dt);

    if (this.gameMode !== 'endless') {
      this.timeLeft = Math.max(0, this.timeLeft - dt);
      if (this.timeLeft <= 0) {
        this.triggerGameOver(false);
        return;
      }
    }

    // Smoothly transition lighting & weather blends
    const tod = this.getCurrentTimeOfDay();
    const weather = this.getCurrentWeather();
    this.duskBlend += ((tod === 'dusk' ? 1 : 0) - this.duskBlend) * Math.min(1, dt * 1.4);
    this.nightBlend += ((tod === 'night' ? 1 : 0) - this.nightBlend) * Math.min(1, dt * 1.4);
    this.rainBlend += ((weather === 'rain' ? 1 : 0) - this.rainBlend) * Math.min(1, dt * 1.6);
    this.dustBlend += ((weather === 'dust' ? 1 : 0) - this.dustBlend) * Math.min(1, dt * 1.6);

    this.effects.updateRain(this.rainBlend, this.width, this.height, dt);

    const wantsNitro = this.input.nitro && this.playerNitro > 1;
    this.isNitroActive = wantsNitro;
    if (this.isNitroActive && !this.wasNitroActive) {
      this.audio.playNitroIgnite();
      this.triggerHaptic(18);
      this.playerSquash = 0.08;
      this.shakeMag = Math.max(this.shakeMag, 3.5);
    }
    this.wasNitroActive = this.isNitroActive;

    const cappedBaseMax = getEffectiveMaxSpeedKmh(this.effectiveSpec.maxSpeedKmh, this.customization);
    const cappedCruise = Math.min(this.effectiveSpec.cruiseSpeedKmh, cappedBaseMax);
    const sectorSpeedBonus = (this.sector - 1) * 10;
    const modeSpeedMult = this.gameMode === 'blitz' ? 1.15 : 1.0;
    const nitroMult = 1.28 * this.effectiveSpec.nitroThrustBonus;
    const effectiveMax = (cappedBaseMax * modeSpeedMult + sectorSpeedBonus) * (this.isNitroActive ? nitroMult : 1.0);
    const minSpeed = 100;

    if (this.isNitroActive) {
      const drainMult = this.gameMode === 'blitz' ? 0.7 : 1.0;
      this.playerNitro = Math.max(0, this.playerNitro - this.effectiveSpec.nitroDrainRate * drainMult * dt);
      this.playerSpeedKmh += 220 * this.effectiveSpec.accelRate * dt;
    } else {
      const rechargeRate = this.gameMode === 'blitz' ? 10.0 : 4.2;
      this.playerNitro = Math.min(100, this.playerNitro + rechargeRate * dt);
      const accelerating = this.input.up || (this.autoAccelerate && !this.input.down);
      if (this.input.down) {
        this.playerSpeedKmh -= 215 * dt;
      } else if (accelerating) {
        const rampMultiplier = this.mobileMode && !this.input.up
          ? Math.min(1.0, 0.32 + (this.raceElapsed / 7.0) * 0.68)
          : 1.0;
        const targetCap = this.mobileMode && !this.input.up
          ? Math.min(
              effectiveMax,
              cappedCruise + 22 + Math.min(1, this.raceElapsed / 14) * (effectiveMax - cappedCruise - 22)
            )
          : effectiveMax;
        if (this.playerSpeedKmh < targetCap) {
          this.playerSpeedKmh = Math.min(
            targetCap,
            this.playerSpeedKmh + 125 * this.effectiveSpec.accelRate * rampMultiplier * dt
          );
        }
      } else {
        const targetCruise = Math.min(effectiveMax, cappedCruise + sectorSpeedBonus * 0.5);
        this.playerSpeedKmh += (targetCruise - this.playerSpeedKmh) * 1.4 * dt;
      }
    }
    this.playerSpeedKmh = Math.max(minSpeed, Math.min(effectiveMax, this.playerSpeedKmh));
    if (this.playerSpeedKmh > this.peakSpeedKmh) {
      this.peakSpeedKmh = Math.round(this.playerSpeedKmh);
    }

    const scrollFactor = this.getWorldScrollFactor();
    const worldSpeedPx = this.playerSpeedKmh * scrollFactor;
    this.worldDistancePx += worldSpeedPx * dt;
    this.distanceKm += (this.playerSpeedKmh / 3600) * dt * 2.1;

    // Record Ghost sample dynamically in solo mode so long/Endless runs stay <= 720 samples.
    if (!this.isMultiplayer) {
      this.ghostSampleTimer += dt;
      if (this.ghostSampleTimer >= this.ghostSampleInterval) {
        this.ghostSampleTimer = 0;
        const result = recordGhostSample(
          this.recordedGhostSamples,
          {
            t: this.raceElapsed,
            d: this.distanceKm,
            x: this.playerXOffset,
            n: this.isNitroActive ? true : undefined,
          },
          this.ghostSampleInterval,
          MAX_GHOST_SAMPLES
        );
        this.ghostSampleInterval = result.intervalSec;
      }
    }

    const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;
    if (Math.abs(this.playerXOffset - this.lastScoreAnchorX) >= 0.34) {
      this.lastScoreAnchorX = this.playerXOffset;
      this.passiveScoreIdleTimer = 0;
      this.idleScoreWarned = false;
    } else {
      this.passiveScoreIdleTimer += dt;
    }
    const isPassiveScoreActive = this.passiveScoreIdleTimer < 4.0;
    if (!isPassiveScoreActive && !this.idleScoreWarned) {
      this.idleScoreWarned = true;
      this.triggerCallout('CHANGE LANES TO SCORE', 'amber');
    }
    if (isPassiveScoreActive) {
      this.score += this.playerSpeedKmh * 0.14 * this.combo * modeScoreMult * dt;
    }
    if (!this.isMultiplayer && this.score > this.highScore) {
      this.highScore = Math.floor(this.score);
      this.isNewBest = true;
    }

    if (this.distanceKm >= this.nextCheckpointKm) {
      this.sector += 1;
      this.nextCheckpointKm += SECTOR_LENGTH_KM;
      const baseBonus = this.gameMode === 'blitz'
        ? Math.max(8, 12 - Math.floor(this.sector * 0.5))
        : Math.max(10, 15 - Math.floor(this.sector * 0.6));
      if (this.gameMode !== 'endless') {
        this.timeLeft = Math.min(60, this.timeLeft + baseBonus);
      }
      this.score += Math.round(1000 * this.sector * modeScoreMult);
      const biome = this.getCurrentBiome();
      const nextTod = this.getCurrentTimeOfDay();
      const nextWeather = this.getCurrentWeather();
      const envHint =
        nextWeather === 'rain'
          ? ' · RAIN'
          : nextWeather === 'dust'
            ? ' · DUST STORM'
            : nextTod === 'night'
              ? ' · NIGHT'
              : nextTod === 'dusk'
                ? ' · DUSK'
                : '';
      this.sectorBanner = `SECTOR ${this.sector} · ${BIOMES[biome].label.toUpperCase()}${envHint}`;
      this.sectorBannerTimer = 2.8;
      this.triggerCallout(
        this.gameMode === 'endless' ? `SECTOR ${this.sector} CLEARED` : `CHECKPOINT +${baseBonus}S`,
        'emerald'
      );
      this.audio.playCheckpoint();

      // Spawn Chief Interceptor boss every 2nd sector.
      if (!this.isMultiplayer && this.sector % 2 === 0 && this.sector > this.lastBossSector) {
        this.lastBossSector = this.sector;
        if (!this.world.traffic.some((t) => t.kind === 'boss' && t.rivalState !== 'spun_out')) {
          const bossCallout = this.world.spawnBossInterceptor({
            height: this.height,
            playerXOffset: this.playerXOffset,
            playerSpeedKmh: this.playerSpeedKmh,
            gameMode: this.gameMode,
          });
          this.triggerCallout(bossCallout.calloutText, bossCallout.calloutTone);
        }
      }
    }

    this.curvePhaseTimer -= dt;
    if (this.curvePhaseTimer <= 0) {
      this.curvePhaseTimer = 2.6 + this.rng() * 3.2;
      const r = this.rng();
      if (r < 0.28) {
        this.curveTarget = 0;
      } else {
        this.curveTarget = (this.rng() < 0.5 ? -1 : 1) * (0.45 + this.rng() * 0.65);
      }
    }
    this.curveCurrent += (this.curveTarget - this.curveCurrent) * Math.min(1, dt * 1.35);

    let steerDir = 0;
    if (this.input.left) steerDir -= 1;
    if (this.input.right) steerDir += 1;
    if (typeof this.input.tiltSteer === 'number' && Math.abs(this.input.tiltSteer) > 0.04) {
      steerDir = Math.max(-1.25, Math.min(1.25, steerDir + this.input.tiltSteer));
    }

    const curvePull = -this.curveCurrent * (this.playerSpeedKmh / 280) * 0.36;
    const dustWind = this.dustBlend > 0.2 ? Math.sin(this.globalTime * 1.3) * 0.32 * this.dustBlend : 0;
    const oilWobble = this.oilSlipTimer > 0 ? Math.sin(this.globalTime * 24) * 1.45 : 0;
    const rainGripFactor = 1 - this.rainBlend * Math.max(0.03, 0.16 - this.upgrades.tires * 0.035);

    const steerForce = steerDir * 4.9 * this.effectiveSpec.handling * rainGripFactor;
    this.playerVx += (steerForce + curvePull + dustWind + oilWobble) * dt;
    const lateralDamping = this.rainBlend > 0.2 ? 0.035 : 0.018;
    this.playerVx *= Math.pow(lateralDamping, dt);
    this.playerXOffset += this.playerVx * dt;

    if (Math.abs(this.playerXOffset) > 0.89) {
      this.playerXOffset = Math.sign(this.playerXOffset) * 0.89;
      this.playerVx *= -0.35;
      this.playerSpeedKmh = Math.max(minSpeed, this.playerSpeedKmh - 95 * dt);
      this.shakeMag = Math.max(this.shakeMag, 2.2);
      if (Math.random() < 0.45) {
        const px = this.getRoadCenterX(this.getPlayerY()) + this.playerXOffset * this.getRoadHalfWidth();
        this.effects.spawnBurst(px + Math.sign(this.playerXOffset) * 16, this.getPlayerY(), '#F59E0B', 2, 'spark');
      }
    }

    if (Math.abs(this.playerXOffset) >= 0.865) {
      this.wallScrapeTimer += dt;
      if (this.wallScrapeTimer >= 0.5 && !this.wallScrapeWarned) {
        this.wallScrapeWarned = true;
        this.triggerCallout('WALL SCRAPE!', 'crimson');
      }
      if (this.wallScrapeTimer >= 1.2 && this.invulnTimer <= 0) {
        this.handleWallScrapeDamage(minSpeed);
        if (this.status !== 'PLAYING') return;
      }
    } else if (Math.abs(this.playerXOffset) < 0.85) {
      this.wallScrapeTimer = Math.max(0, this.wallScrapeTimer - dt * 1.5);
      if (this.wallScrapeTimer < 0.25) {
        this.wallScrapeWarned = false;
      }
    }

    const targetYaw = Math.max(-0.34, Math.min(0.34, this.playerVx * 0.18 + oilWobble * 0.14));
    this.playerYaw += (targetYaw - this.playerYaw) * Math.min(1, dt * 14);

    const driftIntensity = Math.min(
      1,
      Math.max(0, (Math.abs(this.playerVx) - 0.55) / 1.1) + (this.oilSlipTimer > 0 ? 0.6 : 0)
    );
    const playerScreenX = this.getRoadCenterX(this.getPlayerY()) + this.playerXOffset * this.getRoadHalfWidth();
    const playerScreenY = this.getPlayerY();

    if (driftIntensity > 0.18) {
      const cos = Math.cos(this.playerYaw);
      const sin = Math.sin(this.playerYaw);
      const scale = this.getEntityScale();
      const rearY = 18 * scale;
      const halfTrack = 12 * scale;
      const lx = playerScreenX - halfTrack * cos - rearY * sin;
      const ly = playerScreenY - halfTrack * sin + rearY * cos;
      const rx = playerScreenX + halfTrack * cos - rearY * sin;
      const ry = playerScreenY + halfTrack * sin + rearY * cos;

      if (this.prevWheelPos) {
        this.effects.addSkid(this.prevWheelPos.lx, this.prevWheelPos.ly + worldSpeedPx * dt, lx, ly, driftIntensity * 0.55, scale);
        this.effects.addSkid(this.prevWheelPos.rx, this.prevWheelPos.ry + worldSpeedPx * dt, rx, ry, driftIntensity * 0.55, scale);
      }
      this.prevWheelPos = { lx, ly, rx, ry };

      if (Math.random() < driftIntensity * 0.75) {
        this.effects.spawnParticle(lx, ly, (Math.random() - 0.5) * 35, 60 + Math.random() * 40, 0.38, 6 + Math.random() * 5, '#CBD5E1', 0.35, 'smoke');
        this.effects.spawnParticle(rx, ry, (Math.random() - 0.5) * 35, 60 + Math.random() * 40, 0.38, 6 + Math.random() * 5, '#CBD5E1', 0.35, 'smoke');
      }
    } else {
      this.prevWheelPos = null;
    }

    if (this.isNitroActive) {
      const tailY = playerScreenY + 28 * this.getEntityScale();
      for (const offset of [-7, 7]) {
        this.effects.spawnParticle(
          playerScreenX + offset + (Math.random() - 0.5) * 3,
          tailY,
          (Math.random() - 0.5) * 28,
          170 + Math.random() * 110,
          0.16,
          4.5 + Math.random() * 3.5,
          Math.random() < 0.45 ? '#FEF08A' : '#F97316',
          0.9,
          'flame'
        );
      }
    }

    this.audio.updateContinuous(true, this.playerSpeedKmh / this.effectiveSpec.maxSpeedKmh, this.isNitroActive, driftIntensity);

    if (Math.abs(this.playerXOffset - this.lastCampAnchorX) >= 0.14) {
      this.lastCampAnchorX = this.playerXOffset;
      this.antiCampTimer = 0;
    } else {
      this.antiCampTimer += dt;
    }
    this.antiCampDispatchCooldown = Math.max(0, this.antiCampDispatchCooldown - dt);

    const modeDensityMult =
      this.gameMode === 'hardcore' ? 0.65 : this.gameMode === 'blitz' ? 0.78 : 1.0;
    const densityFactor = Math.max(0.36, (1.0 - (this.sector - 1) * 0.11) * modeDensityMult);
    this.trafficSpawnTimer -= dt;
    if (this.trafficSpawnTimer <= 0) {
      this.trafficSpawnTimer = (0.62 + this.rng() * 0.75) * densityFactor;
      if (this.world.traffic.length < 9 + this.sector + (this.gameMode === 'hardcore' ? 3 : 0)) {
        this.spawnTrafficCar(false);
      }
    } else if (
      !this.isMultiplayer &&
      this.antiCampTimer >= 2.6 &&
      this.antiCampDispatchCooldown <= 0 &&
      this.world.traffic.length < 10 + this.sector + (this.gameMode === 'hardcore' ? 3 : 0)
    ) {
      if (this.spawnTrafficCar(false, undefined, clampTrafficOffset(this.playerXOffset))) {
        this.antiCampDispatchCooldown = 1.75;
      }
    }

    this.rivalSpawnTimer -= dt;
    if (this.rivalSpawnTimer <= 0) {
      const rivalBase = this.gameMode === 'hardcore' ? 7.2 : 11.5;
      this.rivalSpawnTimer = Math.max(4.5, rivalBase - this.sector * 1.1) + this.rng() * 3.5;
      if (!this.world.traffic.some((t) => (t.kind === 'rival' || t.kind === 'boss') && t.rivalState !== 'spun_out')) {
        this.spawnTrafficCar(true);
      }
    }

    // Oncoming emergency interceptors starting Sector 2+
    if (this.sector >= 2) {
      this.oncomingSpawnTimer -= dt;
      if (this.oncomingSpawnTimer <= 0) {
        this.oncomingSpawnTimer = Math.max(6.5, 13.5 - this.sector * 0.9) + this.rng() * 4.5;
        if (!this.world.traffic.some((t) => t.kind === 'oncoming')) {
          const oncomingCallout = this.world.spawnOncomingCar({
            playerXOffset: this.playerXOffset,
            isMultiplayer: this.isMultiplayer,
            isPlaying: this.status === 'PLAYING',
            rng: this.rng,
          });
          this.triggerCallout(oncomingCallout.calloutText, oncomingCallout.calloutTone);
        }
      }
    }

    this.pickupSpawnTimer -= dt;
    if (this.pickupSpawnTimer <= 0) {
      this.pickupSpawnTimer = 4.2 + this.rng() * 3.0;
      this.world.spawnPickup({
        armor: this.armor,
        baseMaxArmor: this.effectiveSpec.maxArmor,
        gameMode: this.gameMode,
        rng: this.rng,
      });
    }

    this.hazardSpawnTimer -= dt;
    if (this.hazardSpawnTimer <= 0) {
      this.hazardSpawnTimer = Math.max(2.8, 5.2 - this.sector * 0.45) + this.rng() * 2.5;
      this.world.spawnHazard({ sector: this.sector, rng: this.rng });
    }

    this.world.updateScenery(
      worldSpeedPx,
      dt,
      this.width,
      this.height,
      this.getCurrentBiome(),
      this.getEntityScale(),
      this.rng
    );
    this.updateHazards(worldSpeedPx, scrollFactor, dt, playerScreenX, playerScreenY);
    this.updatePickups(worldSpeedPx, dt, playerScreenX, playerScreenY);
    this.updateTraffic(worldSpeedPx, scrollFactor, dt, playerScreenX, playerScreenY);
    this.effects.update(worldSpeedPx, dt);

    if (this.isMultiplayer && this.onTelemetry) {
      this.telemetrySyncTimer += dt;
      if (this.telemetrySyncTimer >= 0.085) {
        this.telemetrySyncTimer = 0;
        this.onTelemetry({
          xOffset: Number(this.playerXOffset.toFixed(3)),
          distanceKm: Number(this.distanceKm.toFixed(4)),
          speedKmh: Math.round(this.playerSpeedKmh),
          score: Math.floor(this.score),
          armor: this.armor,
          isNitroActive: this.isNitroActive,
          nearMissCount: this.nearMissCount,
          takedowns: this.takedowns,
          peakSpeedKmh: this.peakSpeedKmh,
          sector: this.sector,
          finished: false,
          wrecked: false,
        });
      }
    }

    this.hudSyncTimer += dt;
    if (this.hudSyncTimer >= 0.065) {
      this.hudSyncTimer = 0;
      this.emitHudSnapshot();
    }
  }

  private updateAttractMode(dt: number): void {
    const baseAttract = this.mobileMode ? 128 : 185;
    this.playerSpeedKmh = baseAttract + Math.sin(this.globalTime * 0.5) * 16;
    const scrollFactor = this.getWorldScrollFactor();
    const worldSpeedPx = this.playerSpeedKmh * scrollFactor;
    this.worldDistancePx += worldSpeedPx * dt;

    this.curvePhaseTimer -= dt;
    if (this.curvePhaseTimer <= 0) {
      this.curvePhaseTimer = 3.5 + this.rng() * 2.5;
      this.curveTarget = (this.rng() < 0.5 ? -1 : 1) * (0.3 + this.rng() * 0.45);
    }
    this.curveCurrent += (this.curveTarget - this.curveCurrent) * dt * 1.1;

    const playerY = this.getPlayerY();
    let desiredOffset = Math.sin(this.globalTime * 0.45) * 0.45;
    for (const car of this.world.traffic) {
      if (car.y < playerY && car.y > playerY - 240 && Math.abs(car.xOffset - this.playerXOffset) < 0.42) {
        desiredOffset = car.xOffset > 0 ? -0.52 : 0.52;
        break;
      }
    }
    const diff = desiredOffset - this.playerXOffset;
    this.playerVx += diff * 4.5 * dt;
    this.playerVx *= Math.pow(0.03, dt);
    this.playerXOffset = Math.max(-0.82, Math.min(0.82, this.playerXOffset + this.playerVx * dt));
    this.playerYaw = this.playerVx * 0.16;

    this.trafficSpawnTimer -= dt;
    if (this.trafficSpawnTimer <= 0) {
      this.trafficSpawnTimer = 1.05;
      if (this.world.traffic.length < 6) {
        this.spawnTrafficCar(false);
      }
    }

    this.world.updateScenery(
      worldSpeedPx,
      dt,
      this.width,
      this.height,
      this.getCurrentBiome(),
      this.getEntityScale(),
      this.rng
    );
    this.world.stepAttractTraffic(this.playerSpeedKmh, scrollFactor, dt, this.height);
    this.effects.update(worldSpeedPx, dt);
  }

  private getPlayerY(): number {
    return this.mobileMode ? this.height * 0.67 : this.height * 0.77;
  }

  private spawnTrafficCar(isRival: boolean, customY?: number, forcedXOffset?: number): boolean {
    const res = this.world.spawnTrafficCar({
      isRival,
      customY,
      forcedXOffset,
      height: this.height,
      playerXOffset: this.playerXOffset,
      playerSpeedKmh: this.playerSpeedKmh,
      isMultiplayer: this.isMultiplayer,
      isPlaying: this.status === 'PLAYING',
      antiCampTimer: this.antiCampTimer,
      rng: this.rng,
    });
    if (res.calloutText && res.calloutTone) {
      this.triggerCallout(res.calloutText, res.calloutTone);
    }
    return res.spawned;
  }

  private updateHazards(
    worldSpeedPx: number,
    _scrollFactor: number,
    dt: number,
    playerX: number,
    playerY: number
  ): void {
    const roadHalf = this.getRoadHalfWidth();
    const scale = this.getEntityScale();
    for (let i = this.world.hazards.length - 1; i >= 0; i--) {
      const h = this.world.hazards[i];
      h.y += worldSpeedPx * dt;

      if (!h.triggered) {
        const hx = this.getRoadCenterX(h.y) + h.xOffset * roadHalf;
        const dx = Math.abs(hx - playerX);
        const dy = Math.abs(h.y - playerY);
        if (dx < (h.width * 0.5 + 14) * scale && dy < (h.height * 0.5 + 24) * scale) {
          if (h.kind === 'oil') {
            h.triggered = true;
            this.oilSlipTimer = 0.6;
            this.triggerCallout('OIL SLICK!', 'amber');
            this.audio.playCrash(false);
            this.effects.spawnBurst(hx, h.y, '#94A3B8', 8, 'smoke');
          } else if (h.kind === 'roadblock') {
            if (this.isNitroActive) {
              h.triggered = true;
              const pts = Math.round(300 * this.combo);
              this.score += pts;
              this.shakeMag = Math.max(this.shakeMag, 8);
              this.triggerCallout(`BARRICADE SMASH +${pts}`, 'amber');
              this.audio.playTakedown();
              this.triggerHaptic(28);
              this.effects.spawnBurst(hx, h.y, '#EF4444', 18, 'debris');
            } else if (this.invulnTimer <= 0) {
              h.triggered = true;
              this.armor -= 1;
              this.invulnTimer = 1.2 + this.effectiveSpec.extraInvulnSec;
              this.playerHitFlash = 0.22;
              this.playerSpeedKmh = Math.max(95, this.playerSpeedKmh * 0.65);
              this.shakeMag = 16;
              this.audio.playCrash(true);
              this.triggerHaptic([40, 25, 65]);
              this.effects.spawnBurst(hx, h.y, '#F97316', 20, 'debris');
              if (this.armor <= 0) {
                this.armor = 0;
                this.triggerGameOver(true);
                return;
              }
              this.triggerCallout('ROADBLOCK HIT! ARMOR -1', 'crimson');
            }
            // Keep roadblock visible during i-frames.
          } else {
            h.triggered = true;
            if (!this.isNitroActive) {
              this.playerSpeedKmh = Math.max(100, this.playerSpeedKmh - 24);
              this.shakeMag = Math.max(this.shakeMag, 4.5);
            } else {
              this.score += 100 * this.combo;
            }
            this.audio.playCrash(false);
            this.effects.spawnBurst(hx, h.y, '#F97316', 12, 'debris');
          }
        }
      }

      if (h.y > this.height + 100) {
        this.world.hazards.splice(i, 1);
      }
    }
  }

  private updatePickups(worldSpeedPx: number, dt: number, playerX: number, playerY: number): void {
    const roadHalf = this.getRoadHalfWidth();
    const scale = this.getEntityScale();
    for (let i = this.world.pickups.length - 1; i >= 0; i--) {
      const p = this.world.pickups[i];
      p.y += worldSpeedPx * dt;
      p.bobPhase += dt * 5;

      if (!p.collected) {
        const px = this.getRoadCenterX(p.y) + p.xOffset * roadHalf;
        const dx = Math.abs(px - playerX);
        const dy = Math.abs(p.y - playerY);
        if (dx < 30 * scale && dy < 38 * scale) {
          p.collected = true;
          if (p.kind === 'nitro') {
            this.playerNitro = Math.min(100, this.playerNitro + 38);
            this.score += 200 * this.combo;
            this.triggerCallout('NITRO +38%', 'amber');
            this.effects.spawnBurst(px, p.y, '#F59E0B', 14, 'spark');
          } else {
            const maxArm = this.gameMode === 'hardcore' ? 1 : this.effectiveSpec.maxArmor;
            this.armor = Math.min(maxArm, this.armor + 1);
            this.score += 250 * this.combo;
            this.triggerCallout('ARMOR REPAIRED', 'emerald');
            this.effects.spawnBurst(px, p.y, '#10B981', 14, 'spark');
          }
          this.audio.playPickup(p.kind);
        }
      }

      if (p.collected || p.y > this.height + 80) {
        this.world.pickups.splice(i, 1);
      }
    }
  }

  private updateTraffic(
    _worldSpeedPx: number,
    scrollFactor: number,
    dt: number,
    playerX: number,
    playerY: number
  ): void {
    const roadHalf = this.getRoadHalfWidth();
    const scale = this.getEntityScale();

    for (let i = this.world.traffic.length - 1; i >= 0; i--) {
      const car = this.world.traffic[i];
      const motionStatus = this.world.stepTrafficCarMotion(car, {
        scrollFactor,
        dt,
        height: this.height,
        roadHalf,
        playerXOffset: this.playerXOffset,
        playerSpeedKmh: this.playerSpeedKmh,
        playerY,
        rng: this.rng,
        getRoadCenterX: (y) => this.getRoadCenterX(y),
        onSpunOutSmoke: (x, y) => {
          this.effects.spawnParticle(x, y, (Math.random() - 0.5) * 40, 80, 0.35, 7, '#CBD5E1', 0.45, 'smoke');
        },
      });
      if (motionStatus === 'spun_out_removed') {
        this.world.traffic.splice(i, 1);
        continue;
      }
      if ((car.kind === 'rival' || car.kind === 'boss') && car.rivalState === 'spun_out') {
        continue;
      }

      const carScreenX = this.getRoadCenterX(car.y) + car.xOffset * roadHalf;
      const dx = Math.abs(carScreenX - playerX);
      const dy = Math.abs(car.y - playerY);
      const hitW = (car.width * 0.5 + 14) * scale;
      const hitH = (car.height * 0.5 + 25) * scale;

      if (dx < hitW && dy < hitH) {
        const aggressiveHit = this.isNitroActive || Math.abs(this.playerVx) > 1.15;
        if (car.kind === 'boss' && aggressiveHit && this.invulnTimer <= 0) {
          const nextHp = Math.max(0, (car.bossHp ?? 3) - 1);
          car.bossHp = nextHp;
          car.hitFlash = 0.25;
          this.invulnTimer = 0.85;
          this.hitstopTimer = 0.05;
          this.shakeMag = 14;
          const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;

          if (nextHp <= 0) {
            car.rivalState = 'spun_out';
            car.spinVel = carScreenX > playerX ? 13 : -13;
            this.takedowns += 1;
            this.bossesDefeated += 1;
            this.combo = Math.min(8, this.combo + 2);
            this.comboDecayTimer = 4.6;
            this.comboMaxDuration = 4.6;
            const pts = Math.round(1500 * this.combo * modeScoreMult);
            this.score += pts;
            this.playerNitro = 100;
            if (this.gameMode !== 'endless') {
              this.timeLeft = Math.min(60, this.timeLeft + 6);
            }
            this.audio.playTakedown();
            this.triggerHaptic([50, 30, 80]);
            this.triggerCallout(`CHIEF WRECKED +${pts}`, 'amber');
            this.effects.spawnBurst(carScreenX, car.y, '#F59E0B', 32, 'spark');
          } else {
            const pts = Math.round(400 * this.combo * modeScoreMult);
            this.score += pts;
            car.y -= 55;
            this.playerVx = (playerX >= carScreenX ? 1 : -1) * 1.45;
            this.audio.playTakedown();
            this.triggerHaptic(32);
            this.triggerCallout(`CHIEF ARMOR CRACKED (${nextHp} LEFT)`, 'amber');
            this.effects.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#F59E0B', 20, 'spark');
          }
          this.emitHudSnapshot();
          continue;
        }

        if (car.kind === 'rival' && aggressiveHit) {
          car.rivalState = 'spun_out';
          car.spinVel = carScreenX > playerX ? 11 : -11;
          car.hitFlash = 0.22;
          this.takedowns += 1;
          this.combo = Math.min(8, this.combo + 1);
          this.comboDecayTimer = 4.2;
          this.comboMaxDuration = 4.2;
          const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;
          const pts = Math.round(500 * this.combo * modeScoreMult);
          this.score += pts;
          this.playerNitro = Math.min(100, this.playerNitro + 28);
          this.hitstopTimer = 0.055;
          this.shakeMag = 14;
          this.audio.playTakedown();
          this.triggerHaptic([30, 15, 45]);
          this.triggerCallout(`RIVAL TAKEDOWN +${pts}`, 'amber');
          this.effects.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#F59E0B', 26, 'spark');
          this.emitHudSnapshot();
          continue;
        }

        if (this.invulnTimer <= 0) {
          this.handlePlayerCrash(car, carScreenX, playerX, playerY);
        } else {
          car.xOffset += (carScreenX >= playerX ? 0.35 : -0.35) * dt * 4;
        }
      } else if (
        !car.nearMissed &&
        Math.abs(this.playerXOffset) < 0.84 &&
        dy < hitH + 14 * scale &&
        dx < hitW + 28 * scale &&
        this.playerSpeedKmh > 125
      ) {
        car.nearMissed = true;
        this.nearMissCount += 1;
        this.combo = Math.min(8, this.combo + 1);
        this.comboDecayTimer = 3.8;
        this.comboMaxDuration = 3.8;
        const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;
        const pts = Math.round(150 * this.combo * modeScoreMult);
        this.score += pts;
        this.playerNitro = Math.min(100, this.playerNitro + 14);
        this.audio.playNearMiss(this.combo);
        this.triggerCallout(this.combo > 1 ? `NEAR MISS x${this.combo}` : 'NEAR MISS!', 'amber');
        const sparkX = (carScreenX + playerX) * 0.5;
        this.effects.spawnBurst(sparkX, playerY - 6, '#FBBF24', 10, 'spark');
      }

      if (!car.passed && car.y > playerY + 60) {
        car.passed = true;
        if (this.passiveScoreIdleTimer < 4.0 && Math.abs(this.playerXOffset) < 0.84) {
          const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;
          this.score += 35 * this.combo * modeScoreMult;
        }
      }

      if (car.y > this.height + 160 || car.y < -360) {
        this.world.traffic.splice(i, 1);
      }
    }
  }

  private handlePlayerCrash(car: TrafficCar, carScreenX: number, playerX: number, playerY: number): void {
    this.armor -= 1;
    this.invulnTimer = 1.45 + this.effectiveSpec.extraInvulnSec;
    this.playerHitFlash = 0.22;
    car.hitFlash = 0.22;
    this.playerSquash = -0.11;
    this.combo = 1;
    this.comboDecayTimer = 0;
    this.comboMaxDuration = 4.0;

    const pushDir = playerX >= carScreenX ? 1 : -1;
    this.playerVx = pushDir * 2.1;
    const speedKeep = this.upgrades.armor >= 1 ? 0.72 : 0.62;
    this.playerSpeedKmh = Math.max(95, this.playerSpeedKmh * speedKeep);
    car.y -= 35;

    this.hitstopTimer = 0.06;
    this.shakeMag = 18;
    this.audio.playCrash(true);
    this.triggerHaptic([45, 25, 70]);
    this.effects.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#FB923C', 24, 'spark');
    this.effects.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#E2E8F0', 10, 'debris');

    if (this.armor <= 0) {
      this.armor = 0;
      this.triggerGameOver(true);
    } else {
      this.triggerCallout('IMPACT! ARMOR -1', 'crimson');
      this.emitHudSnapshot();
    }
  }

  private handleWallScrapeDamage(minSpeed: number): void {
    const side = Math.sign(this.playerXOffset || 1);
    this.wallScrapeTimer = 0;
    this.wallScrapeWarned = false;
    this.armor -= 1;
    this.invulnTimer = 1.45 + this.effectiveSpec.extraInvulnSec;
    this.playerHitFlash = 0.22;
    this.playerSquash = -0.11;
    this.combo = 1;
    this.comboDecayTimer = 0;
    this.comboMaxDuration = 4.0;

    this.playerXOffset = Math.max(-0.84, Math.min(0.84, this.playerXOffset - side * 0.05));
    this.playerVx = -side * 2.2;
    const speedKeep = this.upgrades.armor >= 1 ? 0.78 : 0.68;
    this.playerSpeedKmh = Math.max(minSpeed, this.playerSpeedKmh * speedKeep);

    this.hitstopTimer = 0.045;
    this.shakeMag = 14;
    this.audio.playCrash(true);
    this.triggerHaptic([40, 20, 60]);
    const playerY = this.getPlayerY();
    const playerX = this.getRoadCenterX(playerY) + this.playerXOffset * this.getRoadHalfWidth();
    this.effects.spawnBurst(playerX + side * 18, playerY, '#FB923C', 20, 'spark');
    this.effects.spawnBurst(playerX + side * 18, playerY, '#E2E8F0', 8, 'debris');

    if (this.armor <= 0) {
      this.armor = 0;
      this.triggerGameOver(true);
    } else {
      this.triggerCallout('WALL IMPACT! ARMOR -1', 'crimson');
      this.emitHudSnapshot();
    }
  }

  private triggerGameOver(wrecked: boolean): void {
    this.clearInputs();
    this.audio.updateContinuous(false, 0, false, 0);

    const finalScore = Math.floor(this.score);

    if (this.isMultiplayer) {
      const anyAlive = this.remoteRacers.some((r) => !r.finished);
      this.status = anyAlive ? 'MP_WAITING' : 'GAME_OVER';
      if (this.onTelemetry) {
        this.onTelemetry({
          xOffset: Number(this.playerXOffset.toFixed(3)),
          distanceKm: Number(this.distanceKm.toFixed(4)),
          speedKmh: 0,
          score: finalScore,
          armor: this.armor,
          isNitroActive: false,
          nearMissCount: this.nearMissCount,
          takedowns: this.takedowns,
          peakSpeedKmh: this.peakSpeedKmh,
          sector: this.sector,
          finished: true,
          wrecked,
        });
      }
    } else {
      this.status = 'GAME_OVER';
      finalizeGhostSamples(
        this.recordedGhostSamples,
        {
          t: this.raceElapsed,
          d: this.distanceKm,
          x: this.playerXOffset,
          n: this.isNitroActive ? true : undefined,
        },
        MAX_GHOST_SAMPLES
      );
      if (finalScore >= this.highScore && finalScore > 0) {
        this.highScore = finalScore;
        this.isNewBest = true;
        if (this.persistLocalHighScore) {
          try {
            localStorage.setItem(HIGH_SCORE_KEY, String(this.highScore));
          } catch {
            // ignore
          }
        }
      }
    }

    if (this.onRunEnd) {
      this.onRunEnd({
        carSpec: this.carSpec.id,
        gameMode: this.gameMode,
        score: finalScore,
        distanceKm: Number(this.distanceKm.toFixed(2)),
        sector: this.sector,
        peakSpeedKmh: this.peakSpeedKmh,
        nearMissCount: this.nearMissCount,
        takedowns: this.takedowns,
        bossesDefeated: this.bossesDefeated,
        isMultiplayer: this.isMultiplayer,
        wrecked,
        customization: this.customization,
        ghostSamples: this.recordedGhostSamples.slice(),
      });
    }

    this.emitHudSnapshot();
  }

  private triggerCallout(text: string, tone: 'amber' | 'crimson' | 'emerald'): void {
    this.calloutText = text;
    this.calloutTone = tone;
    this.calloutTimer = 1.15;
  }

  private computeMultiplayerRank(): { rank: number; total: number } {
    if (!this.isMultiplayer) return { rank: 1, total: 1 };
    const myScore = Math.floor(this.score);
    let ahead = 0;
    for (const r of this.remoteRacers) {
      if (r.score > myScore || (r.score === myScore && r.distanceKm > this.distanceKm)) {
        ahead += 1;
      }
    }
    return {
      rank: ahead + 1,
      total: this.remoteRacers.length + 1,
    };
  }

  private sampleGhostAtTime(t: number): { xOffset: number; distanceKm: number; isNitro: boolean } | null {
    if (!this.ghostEnabled || !this.ghostReplay || this.ghostReplay.samples.length === 0) {
      return null;
    }
    const samples = this.ghostReplay.samples;
    if (t <= samples[0].t) {
      this.lastGhostSampleIdx = 0;
      return { xOffset: samples[0].x, distanceKm: samples[0].d, isNitro: Boolean(samples[0].n) };
    }
    const lastIdx = samples.length - 1;
    const last = samples[lastIdx];
    if (t >= last.t) {
      this.lastGhostSampleIdx = Math.max(0, lastIdx - 1);
      return { xOffset: last.x, distanceKm: last.d, isNitro: false };
    }
    let startIdx = this.lastGhostSampleIdx;
    if (startIdx < 0 || startIdx >= lastIdx || t < samples[startIdx].t) {
      startIdx = 0;
    }
    for (let i = startIdx; i < lastIdx; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      if (t >= a.t && t <= b.t) {
        this.lastGhostSampleIdx = i;
        const span = Math.max(0.001, b.t - a.t);
        const alpha = (t - a.t) / span;
        return {
          xOffset: a.x + (b.x - a.x) * alpha,
          distanceKm: a.d + (b.d - a.d) * alpha,
          isNitro: Boolean(a.n || b.n),
        };
      }
    }
    return null;
  }

  private emitHudSnapshot(): void {
    const mp = this.computeMultiplayerRank();
    const effectiveMaxArmor = this.gameMode === 'hardcore' ? 1 : this.effectiveSpec.maxArmor;
    const activeBoss = this.world.traffic.find((t) => t.kind === 'boss' && t.rivalState !== 'spun_out');
    const ghostSample =
      !this.isMultiplayer && this.status === 'PLAYING'
        ? this.sampleGhostAtTime(this.raceElapsed)
        : null;

    this.onHudUpdate({
      status: this.status,
      gameMode: this.gameMode,
      carSpec: this.carSpec.id,
      score: Math.floor(this.score),
      highScore: this.highScore,
      speedKmh: Math.round(this.playerSpeedKmh),
      nitro: Math.round(this.playerNitro),
      isNitroActive: this.isNitroActive,
      armor: this.armor,
      maxArmor: effectiveMaxArmor,
      timeLeft: this.timeLeft,
      sector: this.sector,
      biome: this.getCurrentBiome(),
      timeOfDay: this.getCurrentTimeOfDay(),
      weather: this.getCurrentWeather(),
      distanceKm: Number(this.distanceKm.toFixed(2)),
      combo: this.combo,
      comboTimer:
        this.combo > 1
          ? Math.max(0, Math.min(1, this.comboDecayTimer / this.comboMaxDuration))
          : 0,
      nearMissCount: this.nearMissCount,
      takedowns: this.takedowns,
      bossesDefeated: this.bossesDefeated,
      bossActive: Boolean(activeBoss),
      bossHp: activeBoss?.bossHp ?? 0,
      bossMaxHp: activeBoss?.bossMaxHp ?? 3,
      ghostEnabled: this.ghostEnabled,
      ghostLabel: this.ghostReplay ? `@${this.ghostReplay.username}` : null,
      ghostGapKm: ghostSample ? Number((this.distanceKm - ghostSample.distanceKm).toFixed(2)) : null,
      peakSpeedKmh: this.peakSpeedKmh,
      sectorBanner: this.sectorBanner,
      calloutText: this.calloutText,
      calloutTone: this.calloutTone,
      isNewBest: this.isNewBest,
      isMultiplayer: this.isMultiplayer,
      multiplayerRank: mp.rank,
      multiplayerTotal: mp.total,
    });
  }

  private render(): void {
    const ghostSample =
      !this.isMultiplayer && this.ghostEnabled && this.ghostReplay && this.status === 'PLAYING'
        ? this.sampleGhostAtTime(this.raceElapsed)
        : null;

    renderGameFrame(this.ctx, {
      width: this.width,
      height: this.height,
      biomeId: this.getCurrentBiome(),
      roadHalf: this.getRoadHalfWidth(),
      entityScale: this.getEntityScale(),
      shakeMag: this.shakeMag,
      worldDistancePx: this.worldDistancePx,
      distanceKm: this.distanceKm,
      globalTime: this.globalTime,
      raceElapsed: this.raceElapsed,
      status: this.status,
      isMultiplayer: this.isMultiplayer,
      isNitroActive: this.isNitroActive,
      playerSpeedKmh: this.playerSpeedKmh,
      playerY: this.getPlayerY(),
      playerXOffset: this.playerXOffset,
      playerYaw: this.playerYaw,
      playerBodyStyle: this.carSpec.bodyStyle,
      playerCustomization: this.customization,
      playerHitFlash: this.playerHitFlash,
      playerSquash: this.playerSquash,
      braking: this.input.down,
      invulnTimer: this.invulnTimer,
      nightBlend: this.nightBlend,
      duskBlend: this.duskBlend,
      rainBlend: this.rainBlend,
      dustBlend: this.dustBlend,
      rainDrops: this.effects.rainDrops,
      skids: this.effects.skids,
      hazards: this.world.hazards,
      pickups: this.world.pickups,
      traffic: this.world.traffic,
      scenery: this.world.scenery,
      particles: this.effects.particles,
      remoteRacers: this.remoteRacers,
      ghostEnabled: this.ghostEnabled,
      ghostReplay: this.ghostReplay,
      ghostSample,
      getRoadCenterX: (y) => this.getRoadCenterX(y),
    });
  }
}
