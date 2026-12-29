import { ArcadeAudio } from './audio';
import {
  BiomeId,
  BodyStyle,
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
  Particle,
  PickupKind,
  RemoteRacer,
  RoadHazard,
  RoadPickup,
  SceneryProp,
  SkidSegment,
  SoloGameMode,
  TimeOfDay,
  TrafficCar,
  TrafficKind,
  WHEEL_OPTIONS,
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
  getHardcoreAwareMaxArmor,
  recordGhostSample,
} from './progression';

const HIGH_SCORE_KEY = 'redline_runner_highscore_v1';
const SECTOR_LENGTH_KM = 1.15;
const MAX_PARTICLES = 180;
const MAX_SKIDS = 140;
const KM_TO_WORLD_PX = 6600;

const BIOME_ORDER: BiomeId[] = ['canyon', 'pine', 'coast', 'industrial'];

interface BiomePalette {
  ground: string;
  groundStripe: string;
  asphalt: string;
  asphaltEdge: string;
  curbA: string;
  curbB: string;
  laneLine: string;
  median: string;
  fogTint: string;
  label: string;
}

const BIOMES: Record<BiomeId, BiomePalette> = {
  canyon: {
    ground: '#3A231B',
    groundStripe: '#311D16',
    asphalt: '#16181F',
    asphaltEdge: '#232733',
    curbA: '#D62828',
    curbB: '#EDE7DC',
    laneLine: 'rgba(245, 242, 235, 0.45)',
    median: '#E9A825',
    fogTint: 'rgba(230, 120, 48, 0.08)',
    label: 'Red Rock Gorge',
  },
  pine: {
    ground: '#122119',
    groundStripe: '#0E1B14',
    asphalt: '#14171D',
    asphaltEdge: '#222834',
    curbA: '#D97706',
    curbB: '#E2E8F0',
    laneLine: 'rgba(226, 232, 240, 0.44)',
    median: '#F59E0B',
    fogTint: 'rgba(52, 211, 153, 0.05)',
    label: 'Timberline Pass',
  },
  coast: {
    ground: '#0E1A2B',
    groundStripe: '#0B1523',
    asphalt: '#12151C',
    asphaltEdge: '#1E2533',
    curbA: '#E63946',
    curbB: '#F1FAEE',
    laneLine: 'rgba(241, 250, 238, 0.48)',
    median: '#FBBF24',
    fogTint: 'rgba(56, 189, 248, 0.06)',
    label: 'Pacific Causeway',
  },
  industrial: {
    ground: '#181A20',
    groundStripe: '#13151A',
    asphalt: '#16181D',
    asphaltEdge: '#272B36',
    curbA: '#F59E0B',
    curbB: '#1F2937',
    laneLine: 'rgba(243, 244, 246, 0.42)',
    median: '#EF4444',
    fogTint: 'rgba(245, 158, 11, 0.06)',
    label: 'Foundry Viaduct',
  },
};

const SEDAN_COLORS = [
  { body: '#475569', accent: '#94A3B8' },
  { body: '#3B5998', accent: '#93C5FD' },
  { body: '#4D7C5F', accent: '#A7F3D0' },
  { body: '#78716C', accent: '#D6D3D1' },
  { body: '#9F4A3B', accent: '#FDBA74' },
];

const SPORT_COLORS = [
  { body: '#F59E0B', accent: '#FEF3C7' },
  { body: '#E11D48', accent: '#FFE4E6' },
  { body: '#F8FAFC', accent: '#CBD5E1' },
];

function createSeededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

interface SmoothedRemoteRacer extends RemoteRacer {
  renderXOffset: number;
  renderDistanceKm: number;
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
  private rainDrops: { x: number; y: number; len: number; speed: number }[] = [];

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

  // Entities
  private nextEntityId = 1;
  private traffic: TrafficCar[] = [];
  private pickups: RoadPickup[] = [];
  private hazards: RoadHazard[] = [];
  private scenery: SceneryProp[] = [];
  private particles: Particle[] = [];
  private skids: SkidSegment[] = [];
  private skidIndex = 0;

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

    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particles.push({
        active: false,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        life: 0,
        maxLife: 1,
        size: 3,
        color: '#F59E0B',
        alpha: 1,
        kind: 'spark',
      });
    }
    for (let i = 0; i < MAX_SKIDS; i++) {
      this.skids.push({ x1: 0, y1: 0, x2: 0, y2: 0, alpha: 0, width: 4 });
    }

    this.resize();
    this.seedInitialScenery();
    this.seedAttractTraffic();
    this.emitHudSnapshot();
  }

  private seedRainDrops(): void {
    this.rainDrops = [];
    for (let i = 0; i < 65; i++) {
      this.rainDrops.push({
        x: Math.random() * (this.width + 180),
        y: Math.random() * (this.height + 40) - 20,
        len: 12 + Math.random() * 14,
        speed: 820 + Math.random() * 400,
      });
    }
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

    if (this.rainDrops.length === 0) {
      this.seedRainDrops();
    } else if (prevW !== this.width || prevH !== this.height) {
      const scaleX = this.width / Math.max(1, prevW);
      const scaleY = this.height / Math.max(1, prevH);
      for (const drop of this.rainDrops) {
        drop.x = Math.max(0, Math.min(this.width + 180, drop.x * scaleX));
        drop.y = Math.max(-20, Math.min(this.height + 20, drop.y * scaleY));
      }
    }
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

    this.traffic = [];
    this.pickups = [];
    this.hazards = [];
    this.prevWheelPos = null;
    for (const p of this.particles) p.active = false;
    for (const s of this.skids) s.alpha = 0;

    this.trafficSpawnTimer = this.mobileMode ? 0.95 : 0.6;
    this.pickupSpawnTimer = 3.5;
    this.hazardSpawnTimer = this.gameMode === 'hardcore' ? 3.5 : 5.0;
    this.rivalSpawnTimer = this.gameMode === 'hardcore' ? 6.5 : 10.5;
    this.oncomingSpawnTimer = 9.0;
    this.telemetrySyncTimer = 0;

    this.seedInitialScenery();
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
    this.traffic = [];
    this.pickups = [];
    this.hazards = [];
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

  private laneToOffset(lane: number): number {
    return -0.75 + lane * 0.5;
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

  private seedInitialScenery(): void {
    this.scenery = [];
    for (let y = -80; y < this.height + 100; y += 95) {
      this.spawnSceneryRow(y);
    }
  }

  private spawnSceneryRow(y: number): void {
    const biome = this.getCurrentBiome();
    for (const side of [-1, 1] as const) {
      if (this.rng() < 0.72) {
        let kind: SceneryProp['kind'] = 'rock';
        if (biome === 'canyon') {
          kind = this.rng() < 0.55 ? 'cactus' : 'rock';
        } else if (biome === 'pine') {
          kind = this.rng() < 0.8 ? 'pine' : 'rock';
        } else if (biome === 'coast') {
          kind = this.rng() < 0.55 ? 'lamp' : 'palm';
        } else {
          kind = this.rng() < 0.65 ? 'pylon' : 'lamp';
        }
        const edgeSpread = this.width < 640 ? 22 + this.rng() * 48 : 38 + this.rng() * Math.max(80, this.width * 0.22);
        this.scenery.push({
          side,
          offsetFromEdge: edgeSpread,
          y: y + (this.rng() - 0.5) * 40,
          kind,
          scale: (0.78 + this.rng() * 0.45) * this.getEntityScale(),
          variant: Math.floor(this.rng() * 3),
        });
      }
    }
  }

  private seedAttractTraffic(): void {
    this.traffic = [];
    for (let i = 0; i < 4; i++) {
      this.spawnTrafficCar(false, 80 + i * 165);
    }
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
      this.updateScenery(worldSpeedPx, dt);
      this.updateParticlesAndSkids(worldSpeedPx, dt);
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

    if (this.rainBlend > 0.05) {
      for (const drop of this.rainDrops) {
        drop.x -= 160 * dt;
        drop.y += drop.speed * dt;
        if (drop.y > this.height + 20) {
          drop.y = -20;
          drop.x = Math.random() * (this.width + 180);
        }
      }
    }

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
        if (!this.traffic.some((t) => t.kind === 'boss' && t.rivalState !== 'spun_out')) {
          this.spawnBossInterceptor();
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
        this.spawnBurst(px + Math.sign(this.playerXOffset) * 16, this.getPlayerY(), '#F59E0B', 2, 'spark');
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
        this.addSkid(this.prevWheelPos.lx, this.prevWheelPos.ly + worldSpeedPx * dt, lx, ly, driftIntensity * 0.55);
        this.addSkid(this.prevWheelPos.rx, this.prevWheelPos.ry + worldSpeedPx * dt, rx, ry, driftIntensity * 0.55);
      }
      this.prevWheelPos = { lx, ly, rx, ry };

      if (Math.random() < driftIntensity * 0.75) {
        this.spawnParticle(lx, ly, (Math.random() - 0.5) * 35, 60 + Math.random() * 40, 0.38, 6 + Math.random() * 5, '#CBD5E1', 0.35, 'smoke');
        this.spawnParticle(rx, ry, (Math.random() - 0.5) * 35, 60 + Math.random() * 40, 0.38, 6 + Math.random() * 5, '#CBD5E1', 0.35, 'smoke');
      }
    } else {
      this.prevWheelPos = null;
    }

    if (this.isNitroActive) {
      const tailY = playerScreenY + 28 * this.getEntityScale();
      for (const offset of [-7, 7]) {
        this.spawnParticle(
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
      if (this.traffic.length < 9 + this.sector + (this.gameMode === 'hardcore' ? 3 : 0)) {
        this.spawnTrafficCar(false);
      }
    } else if (
      !this.isMultiplayer &&
      this.antiCampTimer >= 2.6 &&
      this.antiCampDispatchCooldown <= 0 &&
      this.traffic.length < 10 + this.sector + (this.gameMode === 'hardcore' ? 3 : 0)
    ) {
      if (this.spawnTrafficCar(false, undefined, this.clampTrafficOffset(this.playerXOffset))) {
        this.antiCampDispatchCooldown = 1.75;
      }
    }

    this.rivalSpawnTimer -= dt;
    if (this.rivalSpawnTimer <= 0) {
      const rivalBase = this.gameMode === 'hardcore' ? 7.2 : 11.5;
      this.rivalSpawnTimer = Math.max(4.5, rivalBase - this.sector * 1.1) + this.rng() * 3.5;
      if (!this.traffic.some((t) => (t.kind === 'rival' || t.kind === 'boss') && t.rivalState !== 'spun_out')) {
        this.spawnTrafficCar(true);
      }
    }

    // Oncoming emergency interceptors starting Sector 2+
    if (this.sector >= 2) {
      this.oncomingSpawnTimer -= dt;
      if (this.oncomingSpawnTimer <= 0) {
        this.oncomingSpawnTimer = Math.max(6.5, 13.5 - this.sector * 0.9) + this.rng() * 4.5;
        if (!this.traffic.some((t) => t.kind === 'oncoming')) {
          this.spawnOncomingCar();
        }
      }
    }

    this.pickupSpawnTimer -= dt;
    if (this.pickupSpawnTimer <= 0) {
      this.pickupSpawnTimer = 4.2 + this.rng() * 3.0;
      this.spawnPickup();
    }

    this.hazardSpawnTimer -= dt;
    if (this.hazardSpawnTimer <= 0) {
      this.hazardSpawnTimer = Math.max(2.8, 5.2 - this.sector * 0.45) + this.rng() * 2.5;
      this.spawnHazard();
    }

    this.updateScenery(worldSpeedPx, dt);
    this.updateHazards(worldSpeedPx, scrollFactor, dt, playerScreenX, playerScreenY);
    this.updatePickups(worldSpeedPx, dt, playerScreenX, playerScreenY);
    this.updateTraffic(worldSpeedPx, scrollFactor, dt, playerScreenX, playerScreenY);
    this.updateParticlesAndSkids(worldSpeedPx, dt);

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
    for (const car of this.traffic) {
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
      if (this.traffic.length < 6) {
        this.spawnTrafficCar(false);
      }
    }

    this.updateScenery(worldSpeedPx, dt);
    for (let i = this.traffic.length - 1; i >= 0; i--) {
      const c = this.traffic[i];
      const relSpeed = (this.playerSpeedKmh - c.speedKmh) * scrollFactor;
      c.y += relSpeed * dt;
      if (c.y > this.height + 140 || c.y < -360) {
        this.traffic.splice(i, 1);
      }
    }
    this.updateParticlesAndSkids(worldSpeedPx, dt);
  }

  private getPlayerY(): number {
    return this.mobileMode ? this.height * 0.67 : this.height * 0.77;
  }

  private clampTrafficOffset(offset: number): number {
    return Math.max(-0.86, Math.min(0.86, offset));
  }

  private spawnTrafficCar(isRival: boolean, customY?: number, forcedXOffset?: number): boolean {
    // Draw RNG values upfront to keep multiplayer seeds in sync.
    const laneRoll = Math.floor(this.rng() * 4);
    const rivalDirRoll = isRival ? this.rng() : 0;
    const kindRoll = isRival ? 0 : this.rng();
    const paletteRoll = isRival ? 0 : this.rng();
    const speedRoll = isRival ? 0 : this.rng();

    let xOffset = this.laneToOffset(laneRoll);
    let lane = laneRoll;

    if (forcedXOffset !== undefined) {
      xOffset = this.clampTrafficOffset(forcedXOffset);
      lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
    } else if (!this.isMultiplayer && this.status === 'PLAYING' && customY === undefined && !isRival) {
      const isLingering = this.antiCampTimer >= 2.0;
      const directTargetChance = isLingering ? 0.7 : 0.22;
      const dividerEdgeChance = isLingering ? 0.2 : 0.28;
      const targetRoll = this.rng();
      if (targetRoll < directTargetChance) {
        xOffset = this.clampTrafficOffset(this.playerXOffset);
        lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
      } else if (targetRoll < directTargetChance + dividerEdgeChance) {
        const dividerAndEdgeOffsets = [-0.86, -0.5, 0.0, 0.5, 0.86];
        xOffset = dividerAndEdgeOffsets[Math.floor(this.rng() * dividerAndEdgeOffsets.length)];
        lane = Math.max(0, Math.min(3, Math.round((xOffset + 0.75) / 0.5)));
      }
    }

    const spawnY = customY ?? (isRival ? this.height + 110 : -110);
    let bandCount = 0;
    for (const other of this.traffic) {
      if (Math.abs(other.y - spawnY) < 125 && Math.abs(other.xOffset - xOffset) < 0.42) {
        return false;
      }
      if (!isRival && Math.abs(other.y - spawnY) < 160 && other.rivalState !== 'spun_out') {
        bandCount += 1;
      }
    }
    // Keep at least one lane open.
    if (!isRival && customY === undefined && bandCount >= 3) {
      return false;
    }

    if (isRival) {
      const playerLane = Math.max(0, Math.min(3, Math.round((this.playerXOffset + 0.75) / 0.5)));
      const targetLane = this.isMultiplayer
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
        xOffset: this.laneToOffset(targetLane),
        targetXOffset: this.laneToOffset(targetLane),
        y: this.height + 100,
        width: 32,
        height: 60,
        speedKmh: this.playerSpeedKmh + 55,
        baseSpeedKmh: this.playerSpeedKmh + 25,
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
      this.triggerCallout('RIVAL INTERCEPTOR INBOUND', 'crimson');
      return true;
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
    return true;
  }

  private spawnBossInterceptor(): void {
    const lane = this.playerXOffset >= 0 ? 1 : 2;
    const xOffset = this.laneToOffset(lane);
    const maxHp = this.gameMode === 'hardcore' ? 2 : 3;
    this.traffic.push({
      id: this.nextEntityId++,
      kind: 'boss',
      lane,
      xOffset,
      targetXOffset: xOffset,
      y: this.height + 120,
      width: 40,
      height: 74,
      speedKmh: this.playerSpeedKmh + 70,
      baseSpeedKmh: this.playerSpeedKmh + 22,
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
    this.triggerCallout('CHIEF INTERCEPTOR PURSUIT!', 'crimson');
  }

  private spawnOncomingCar(): void {
    const lane = this.rng() < 0.5 ? 0 : 3;
    const xOffset =
      !this.isMultiplayer && this.status === 'PLAYING' && Math.abs(this.playerXOffset) >= 0.72
        ? Math.sign(this.playerXOffset) * 0.86
        : this.laneToOffset(lane);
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
    this.triggerCallout('ONCOMING SIREN AHEAD', 'crimson');
  }

  private spawnPickup(): void {
    const lane = Math.floor(this.rng() * 4);
    const repairRoll = this.rng();
    const bobRoll = this.rng();
    const maxArm = getHardcoreAwareMaxArmor(this.effectiveSpec.maxArmor, this.gameMode);
    const kind: PickupKind =
      this.armor < maxArm && repairRoll < 0.34 ? 'repair' : 'nitro';
    this.pickups.push({
      id: this.nextEntityId++,
      kind,
      xOffset: this.laneToOffset(lane),
      y: -70,
      bobPhase: bobRoll * Math.PI * 2,
      collected: false,
    });
  }

  private spawnHazard(): void {
    const lane = Math.floor(this.rng() * 4);
    const roll = this.rng();
    const kind = this.sector >= 2 && roll > 0.68 ? 'roadblock' : roll < 0.5 ? 'oil' : 'cones';
    const xOffset =
      kind === 'roadblock'
        ? lane <= 1
          ? -0.5
          : 0.5
        : this.laneToOffset(lane);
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

  private updateScenery(worldSpeedPx: number, dt: number): void {
    for (let i = this.scenery.length - 1; i >= 0; i--) {
      this.scenery[i].y += worldSpeedPx * dt;
      if (this.scenery[i].y > this.height + 120) {
        this.scenery.splice(i, 1);
      }
    }
    let minY = this.height;
    for (const s of this.scenery) {
      if (s.y < minY) minY = s.y;
    }
    if (minY > -60) {
      this.spawnSceneryRow(minY - 95);
    }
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
    for (let i = this.hazards.length - 1; i >= 0; i--) {
      const h = this.hazards[i];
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
            this.spawnBurst(hx, h.y, '#94A3B8', 8, 'smoke');
          } else if (h.kind === 'roadblock') {
            if (this.isNitroActive) {
              h.triggered = true;
              const pts = Math.round(300 * this.combo);
              this.score += pts;
              this.shakeMag = Math.max(this.shakeMag, 8);
              this.triggerCallout(`BARRICADE SMASH +${pts}`, 'amber');
              this.audio.playTakedown();
              this.triggerHaptic(28);
              this.spawnBurst(hx, h.y, '#EF4444', 18, 'debris');
            } else if (this.invulnTimer <= 0) {
              h.triggered = true;
              this.armor -= 1;
              this.invulnTimer = 1.2 + this.effectiveSpec.extraInvulnSec;
              this.playerHitFlash = 0.22;
              this.playerSpeedKmh = Math.max(95, this.playerSpeedKmh * 0.65);
              this.shakeMag = 16;
              this.audio.playCrash(true);
              this.triggerHaptic([40, 25, 65]);
              this.spawnBurst(hx, h.y, '#F97316', 20, 'debris');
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
            this.spawnBurst(hx, h.y, '#F97316', 12, 'debris');
          }
        }
      }

      if (h.y > this.height + 100) {
        this.hazards.splice(i, 1);
      }
    }
  }

  private updatePickups(worldSpeedPx: number, dt: number, playerX: number, playerY: number): void {
    const roadHalf = this.getRoadHalfWidth();
    const scale = this.getEntityScale();
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      const p = this.pickups[i];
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
            this.spawnBurst(px, p.y, '#F59E0B', 14, 'spark');
          } else {
            const maxArm = this.gameMode === 'hardcore' ? 1 : this.effectiveSpec.maxArmor;
            this.armor = Math.min(maxArm, this.armor + 1);
            this.score += 250 * this.combo;
            this.triggerCallout('ARMOR REPAIRED', 'emerald');
            this.spawnBurst(px, p.y, '#10B981', 14, 'spark');
          }
          this.audio.playPickup(p.kind);
        }
      }

      if (p.collected || p.y > this.height + 80) {
        this.pickups.splice(i, 1);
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

    for (let i = this.traffic.length - 1; i >= 0; i--) {
      const car = this.traffic[i];
      if (car.hitFlash > 0) car.hitFlash = Math.max(0, car.hitFlash - dt);
      if (car.brakeFlash > 0) car.brakeFlash = Math.max(0, car.brakeFlash - dt);

      if ((car.kind === 'rival' || car.kind === 'boss') && car.rivalState === 'spun_out') {
        car.spinAngle += car.spinVel * dt;
        car.xOffset += (car.spinVel > 0 ? 0.9 : -0.9) * dt;
        car.y += this.playerSpeedKmh * scrollFactor * dt;
        if (Math.random() < 0.65) {
          const cx = this.getRoadCenterX(car.y) + car.xOffset * roadHalf;
          this.spawnParticle(cx, car.y, (Math.random() - 0.5) * 40, 80, 0.35, 7, '#CBD5E1', 0.45, 'smoke');
        }
        if (car.y > this.height + 160 || Math.abs(car.xOffset) > 1.35) {
          this.traffic.splice(i, 1);
        }
        continue;
      }

      if (car.kind === 'oncoming') {
        if (car.rivalTelegraph > 0) {
          car.rivalTelegraph -= dt;
        } else {
          const oncomingRelPx = (this.playerSpeedKmh + car.speedKmh) * scrollFactor;
          car.y += oncomingRelPx * dt;
        }
      } else if (car.kind === 'rival' || car.kind === 'boss') {
        if (car.rivalState === 'approaching') {
          car.rivalTelegraph -= dt;
          if (car.rivalTelegraph <= 0) {
            car.speedKmh = this.playerSpeedKmh + 62;
            const relSpeed = (this.playerSpeedKmh - car.speedKmh) * scrollFactor;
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
          car.speedKmh = this.playerSpeedKmh;
          car.rivalTelegraph -= dt;
          if (car.rivalTelegraph < 0.65) {
            car.signalDir = this.playerXOffset > car.xOffset ? 1 : -1;
          }
          if (car.rivalTelegraph <= 0) {
            car.rivalState = 'ramming';
            car.targetXOffset = Math.max(-0.82, Math.min(0.82, this.playerXOffset));
            car.rivalTelegraph = car.kind === 'boss' ? 1.0 : 0.9;
          }
        } else if (car.rivalState === 'ramming') {
          car.xOffset += (car.targetXOffset - car.xOffset) * Math.min(1, dt * (car.kind === 'boss' ? 3.5 : 4.2));
          car.y += (this.playerSpeedKmh - (this.playerSpeedKmh - 26)) * scrollFactor * dt;
          car.rivalTelegraph -= dt;
          if (car.rivalTelegraph <= 0) {
            car.rivalState = 'stalking';
            car.signalDir = 0;
            car.rivalTelegraph = car.kind === 'boss' ? 1.4 : 1.5;
          }
        }
      } else {
        if (car.kind === 'sport' && car.signalDir === 0 && car.y > 40 && car.y < playerY - 130 && this.rng() < 0.25 * dt) {
          const dir = car.lane === 0 ? 1 : car.lane === 3 ? -1 : this.rng() < 0.5 ? -1 : 1;
          const nextLane = car.lane + dir;
          const nextOff = this.laneToOffset(nextLane);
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

        const relSpeedPx = (this.playerSpeedKmh - car.speedKmh) * scrollFactor;
        car.y += relSpeedPx * dt;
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
            this.spawnBurst(carScreenX, car.y, '#F59E0B', 32, 'spark');
          } else {
            const pts = Math.round(400 * this.combo * modeScoreMult);
            this.score += pts;
            car.y -= 55;
            this.playerVx = (playerX >= carScreenX ? 1 : -1) * 1.45;
            this.audio.playTakedown();
            this.triggerHaptic(32);
            this.triggerCallout(`CHIEF ARMOR CRACKED (${nextHp} LEFT)`, 'amber');
            this.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#F59E0B', 20, 'spark');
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
          this.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#F59E0B', 26, 'spark');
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
        this.spawnBurst(sparkX, playerY - 6, '#FBBF24', 10, 'spark');
      }

      if (!car.passed && car.y > playerY + 60) {
        car.passed = true;
        if (this.passiveScoreIdleTimer < 4.0 && Math.abs(this.playerXOffset) < 0.84) {
          const modeScoreMult = this.gameMode === 'blitz' ? 1.35 : this.gameMode === 'hardcore' ? 1.6 : 1.0;
          this.score += 35 * this.combo * modeScoreMult;
        }
      }

      if (car.y > this.height + 160 || car.y < -360) {
        this.traffic.splice(i, 1);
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
    this.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#FB923C', 24, 'spark');
    this.spawnBurst((carScreenX + playerX) * 0.5, (car.y + playerY) * 0.5, '#E2E8F0', 10, 'debris');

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
    this.spawnBurst(playerX + side * 18, playerY, '#FB923C', 20, 'spark');
    this.spawnBurst(playerX + side * 18, playerY, '#E2E8F0', 8, 'debris');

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

  private spawnParticle(
    x: number,
    y: number,
    vx: number,
    vy: number,
    life: number,
    size: number,
    color: string,
    alpha: number,
    kind: Particle['kind']
  ): void {
    for (const p of this.particles) {
      if (!p.active) {
        p.active = true;
        p.x = x;
        p.y = y;
        p.vx = vx;
        p.vy = vy;
        p.life = life;
        p.maxLife = life;
        p.size = size;
        p.color = color;
        p.alpha = alpha;
        p.kind = kind;
        return;
      }
    }
  }

  private spawnBurst(x: number, y: number, color: string, count: number, kind: Particle['kind']): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 70 + Math.random() * 230;
      this.spawnParticle(
        x,
        y,
        Math.cos(angle) * speed,
        Math.sin(angle) * speed + 60,
        0.22 + Math.random() * 0.28,
        kind === 'debris' ? 3 + Math.random() * 4 : 2.2 + Math.random() * 3,
        color,
        1,
        kind
      );
    }
  }

  private addSkid(x1: number, y1: number, x2: number, y2: number, alpha: number): void {
    const s = this.skids[this.skidIndex];
    s.x1 = x1;
    s.y1 = y1;
    s.x2 = x2;
    s.y2 = y2;
    s.alpha = alpha;
    s.width = 4.5 * this.getEntityScale();
    this.skidIndex = (this.skidIndex + 1) % MAX_SKIDS;
  }

  private updateParticlesAndSkids(worldSpeedPx: number, dt: number): void {
    for (const p of this.particles) {
      if (!p.active) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.kind === 'smoke') {
        p.size += 12 * dt;
      }
    }

    for (const s of this.skids) {
      if (s.alpha <= 0) continue;
      s.y1 += worldSpeedPx * dt;
      s.y2 += worldSpeedPx * dt;
      s.alpha = Math.max(0, s.alpha - dt * 0.55);
    }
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
      return { xOffset: samples[0].x, distanceKm: samples[0].d, isNitro: Boolean(samples[0].n) };
    }
    const last = samples[samples.length - 1];
    if (t >= last.t) {
      return { xOffset: last.x, distanceKm: last.d, isNitro: false };
    }
    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      if (t >= a.t && t <= b.t) {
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
    const activeBoss = this.traffic.find((t) => t.kind === 'boss' && t.rivalState !== 'spun_out');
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
    const ctx = this.ctx;
    const biome = BIOMES[this.getCurrentBiome()];
    const roadHalf = this.getRoadHalfWidth();
    const entityScale = this.getEntityScale();

    ctx.save();

    if (this.shakeMag > 0.25) {
      const sx = (Math.random() - 0.5) * this.shakeMag;
      const sy = (Math.random() - 0.5) * this.shakeMag;
      ctx.translate(sx, sy);
    }

    ctx.fillStyle = biome.ground;
    ctx.fillRect(-20, -20, this.width + 40, this.height + 40);

    const stripeSpacing = 140;
    const stripeOffset = this.worldDistancePx % (stripeSpacing * 2);
    ctx.fillStyle = biome.groundStripe;
    for (let y = -stripeSpacing * 2 + stripeOffset; y < this.height + stripeSpacing; y += stripeSpacing * 2) {
      ctx.fillRect(0, y, this.width, stripeSpacing);
    }

    const sliceH = 14;
    const steps = Math.ceil(this.height / sliceH) + 2;
    const shoulderPad = Math.round(14 * entityScale);

    ctx.fillStyle = biome.asphaltEdge;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const y = i * sliceH;
      const cx = this.getRoadCenterX(y);
      if (i === 0) ctx.moveTo(cx - roadHalf - shoulderPad, y);
      else ctx.lineTo(cx - roadHalf - shoulderPad, y);
    }
    for (let i = steps; i >= 0; i--) {
      const y = i * sliceH;
      const cx = this.getRoadCenterX(y);
      ctx.lineTo(cx + roadHalf + shoulderPad, y);
    }
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = biome.asphalt;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const y = i * sliceH;
      const cx = this.getRoadCenterX(y);
      if (i === 0) ctx.moveTo(cx - roadHalf, y);
      else ctx.lineTo(cx - roadHalf, y);
    }
    for (let i = steps; i >= 0; i--) {
      const y = i * sliceH;
      const cx = this.getRoadCenterX(y);
      ctx.lineTo(cx + roadHalf, y);
    }
    ctx.closePath();
    ctx.fill();

    const curbStep = 36;
    const curbPhase = this.worldDistancePx % (curbStep * 2);
    const curbW = Math.round(9 * entityScale);
    for (let y = -curbStep * 2 + curbPhase; y < this.height + curbStep; y += curbStep) {
      const idx = Math.floor((y - curbPhase) / curbStep);
      const isA = ((idx % 2) + 2) % 2 === 0;
      ctx.fillStyle = isA ? biome.curbA : biome.curbB;

      const cxTop = this.getRoadCenterX(y);
      const cxBot = this.getRoadCenterX(y + curbStep);

      ctx.beginPath();
      ctx.moveTo(cxTop - roadHalf - curbW, y);
      ctx.lineTo(cxTop - roadHalf, y);
      ctx.lineTo(cxBot - roadHalf, y + curbStep + 1);
      ctx.lineTo(cxBot - roadHalf - curbW, y + curbStep + 1);
      ctx.closePath();
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(cxTop + roadHalf, y);
      ctx.lineTo(cxTop + roadHalf + curbW, y);
      ctx.lineTo(cxBot + roadHalf + curbW, y + curbStep + 1);
      ctx.lineTo(cxBot + roadHalf, y + curbStep + 1);
      ctx.closePath();
      ctx.fill();
    }

    ctx.strokeStyle = biome.median;
    ctx.lineWidth = Math.max(1.8, 2.5 * entityScale);
    for (const offset of [-3.2 * entityScale, 3.2 * entityScale]) {
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const y = i * sliceH;
        const cx = this.getRoadCenterX(y) + offset;
        if (i === 0) ctx.moveTo(cx, y);
        else ctx.lineTo(cx, y);
      }
      ctx.stroke();
    }

    const dashLen = 44;
    const dashGap = 48;
    const dashPeriod = dashLen + dashGap;
    const dashOffset = this.worldDistancePx % dashPeriod;
    ctx.fillStyle = biome.laneLine;

    for (const laneNorm of [-0.5, 0.5]) {
      for (let y = -dashPeriod + dashOffset; y < this.height + dashPeriod; y += dashPeriod) {
        const cxTop = this.getRoadCenterX(y) + laneNorm * roadHalf;
        const cxBot = this.getRoadCenterX(y + dashLen) + laneNorm * roadHalf;
        ctx.beginPath();
        ctx.moveTo(cxTop - 1.8, y);
        ctx.lineTo(cxTop + 1.8, y);
        ctx.lineTo(cxBot + 1.8, y + dashLen);
        ctx.lineTo(cxBot - 1.8, y + dashLen);
        ctx.closePath();
        ctx.fill();
      }
    }

    for (const s of this.skids) {
      if (s.alpha <= 0.01) continue;
      ctx.strokeStyle = `rgba(10, 10, 12, ${s.alpha})`;
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(s.x2, s.y2);
      ctx.stroke();
    }

    for (const h of this.hazards) {
      const hx = this.getRoadCenterX(h.y) + h.xOffset * roadHalf;
      this.drawHazard(ctx, h, hx, entityScale);
    }

    for (const p of this.pickups) {
      if (p.collected) continue;
      const px = this.getRoadCenterX(p.y) + p.xOffset * roadHalf;
      this.drawPickup(ctx, p, px, entityScale);
    }

    for (const car of this.traffic) {
      const cx = this.getRoadCenterX(car.y) + car.xOffset * roadHalf;
      this.drawTrafficCar(ctx, car, cx, entityScale);
    }

    const playerY = this.getPlayerY();
    if (!this.isMultiplayer && this.ghostEnabled && this.ghostReplay && this.status === 'PLAYING') {
      this.drawGhostCar(ctx, playerY, roadHalf, entityScale);
    }

    if (this.isMultiplayer && (this.status === 'PLAYING' || this.status === 'MP_WAITING')) {
      for (const remote of this.remoteRacers) {
        this.drawRemoteRacer(ctx, remote, playerY, roadHalf, entityScale);
      }
    }

    const playerX = this.getRoadCenterX(playerY) + this.playerXOffset * roadHalf;
    const blinkHide = this.invulnTimer > 0 && Math.floor(this.invulnTimer * 18) % 2 === 0;
    const headlightBoost = 1 + this.nightBlend * 1.15 + this.duskBlend * 0.45;
    if (!blinkHide && this.status !== 'MP_WAITING') {
      this.drawCustomizedCar(
        ctx,
        playerX,
        playerY,
        this.playerYaw,
        entityScale,
        this.carSpec.bodyStyle,
        this.customization,
        this.playerHitFlash > 0,
        this.input.down,
        this.playerSquash,
        true,
        headlightBoost
      );
    }

    for (const prop of this.scenery) {
      const roadEdge = this.getRoadCenterX(prop.y) + prop.side * (roadHalf + shoulderPad);
      const px = roadEdge + prop.side * prop.offsetFromEdge;
      this.drawSceneryProp(ctx, prop, px);
    }

    for (const p of this.particles) {
      if (!p.active) continue;
      const ratio = Math.max(0, p.life / p.maxLife);
      ctx.save();
      ctx.globalAlpha = p.alpha * ratio;
      ctx.fillStyle = p.color;
      if (p.kind === 'spark') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * ratio, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'flame') {
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, p.size * 0.65, p.size * 1.4, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'debris') {
        ctx.fillRect(p.x - p.size * 0.5, p.y - p.size * 0.5, p.size, p.size);
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    if (this.status === 'PLAYING' && (this.isNitroActive || this.playerSpeedKmh > 255)) {
      const intensity = this.isNitroActive ? 0.28 : 0.12;
      ctx.strokeStyle = `rgba(245, 242, 235, ${intensity})`;
      ctx.lineWidth = 1.5;
      for (let i = 0; i < 12; i++) {
        const side = i % 2 === 0 ? 0 : 1;
        const lx = side === 0 ? 18 + ((i * 19) % 130) : this.width - 18 - ((i * 23) % 130);
        const ly = ((this.globalTime * 1900 + i * 137) % (this.height + 160)) - 80;
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx, ly + 68);
        ctx.stroke();
      }
    }

    // Dynamic Dusk & Night Lighting Overlay
    if (this.duskBlend > 0.02) {
      const duskGrad = ctx.createLinearGradient(0, 0, 0, this.height);
      duskGrad.addColorStop(0, `rgba(180, 68, 28, ${(0.22 * this.duskBlend).toFixed(3)})`);
      duskGrad.addColorStop(1, `rgba(28, 12, 28, ${(0.18 * this.duskBlend).toFixed(3)})`);
      ctx.fillStyle = duskGrad;
      ctx.fillRect(0, 0, this.width, this.height);
    }
    if (this.nightBlend > 0.02) {
      ctx.fillStyle = `rgba(4, 7, 16, ${(0.42 * this.nightBlend).toFixed(3)})`;
      ctx.fillRect(0, 0, this.width, this.height);
    }

    // Dynamic Rain Streaks & Wet Road Sheen
    if (this.rainBlend > 0.04) {
      ctx.save();
      ctx.strokeStyle = `rgba(186, 230, 253, ${(0.34 * this.rainBlend).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      for (const drop of this.rainDrops) {
        ctx.beginPath();
        ctx.moveTo(drop.x, drop.y);
        ctx.lineTo(drop.x - 5, drop.y + drop.len);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Dynamic Dust Storm Haze
    if (this.dustBlend > 0.04) {
      const dustGrad = ctx.createLinearGradient(0, 0, this.width, this.height);
      dustGrad.addColorStop(0, `rgba(217, 119, 6, ${(0.18 * this.dustBlend).toFixed(3)})`);
      dustGrad.addColorStop(1, `rgba(120, 53, 15, ${(0.14 * this.dustBlend).toFixed(3)})`);
      ctx.fillStyle = dustGrad;
      ctx.fillRect(0, 0, this.width, this.height);
    }

    const grad = ctx.createLinearGradient(0, 0, 0, this.height * 0.45);
    grad.addColorStop(0, biome.fogTint);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.width, this.height * 0.45);

    ctx.restore();
  }

  private drawGhostCar(
    ctx: CanvasRenderingContext2D,
    playerY: number,
    roadHalf: number,
    entityScale: number
  ): void {
    if (!this.ghostReplay) return;
    const sample = this.sampleGhostAtTime(this.raceElapsed);
    if (!sample) return;

    const deltaKm = sample.distanceKm - this.distanceKm;
    const ghostY = playerY - deltaKm * KM_TO_WORLD_PX;

    if (ghostY >= -70 && ghostY <= this.height + 70) {
      const gx = this.getRoadCenterX(ghostY) + sample.xOffset * roadHalf;
      const spec = getCarSpec(this.ghostReplay.carSpec);
      const custom = sanitizeCustomization(this.ghostReplay.customization, spec.defaultCustomization);
      ctx.save();
      ctx.globalAlpha = 0.36;
      this.drawCustomizedCar(
        ctx,
        gx,
        ghostY,
        0,
        entityScale * 0.96,
        spec.bodyStyle,
        { ...custom, paintColor: '#38BDF8', stripeColor: '#F8FAFC' },
        false,
        false,
        0,
        false,
        1
      );
      ctx.globalAlpha = 0.85;
      ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
      const label = `GHOST · @${this.ghostReplay.username.slice(0, 10)}`;
      const textW = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(12, 14, 18, 0.78)';
      ctx.fillRect(gx - textW * 0.5 - 5, ghostY - 46 * entityScale, textW + 10, 15);
      ctx.fillStyle = '#38BDF8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, gx, ghostY - 38.5 * entityScale);
      ctx.restore();
    }
  }

  private drawCustomizedCar(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    yaw: number,
    scale: number,
    bodyStyle: BodyStyle,
    custom: CarCustomization,
    hitFlash: boolean,
    braking: boolean,
    squash: number,
    withHeadlights: boolean,
    headlightIntensity = 1
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(yaw);

    const stretchY = (1 + squash) * scale;
    const stretchX = (1 - squash * 0.55) * scale;
    ctx.scale(stretchX, stretchY);

    if (withHeadlights) {
      const beamAlpha = Math.min(0.65, 0.26 * headlightIntensity);
      const beamLen = 195 + (headlightIntensity - 1) * 75;
      const beamGrad = ctx.createLinearGradient(0, -26, 0, -beamLen);
      beamGrad.addColorStop(0, `rgba(254, 243, 199, ${beamAlpha.toFixed(3)})`);
      beamGrad.addColorStop(1, 'rgba(254, 243, 199, 0)');
      ctx.fillStyle = beamGrad;
      ctx.beginPath();
      ctx.moveTo(-12, -26);
      ctx.lineTo(-42 - (headlightIntensity - 1) * 14, -beamLen);
      ctx.lineTo(42 + (headlightIntensity - 1) * 14, -beamLen);
      ctx.lineTo(12, -26);
      ctx.closePath();
      ctx.fill();
    }

    const halfW = bodyStyle === 'widebody' || bodyStyle === 'pursuit' ? 16.5 : bodyStyle === 'supercar' ? 16 : 15;
    const halfH = bodyStyle === 'muscle' || bodyStyle === 'pursuit' ? 29 : 28;
    const radius = bodyStyle === 'supercar' ? 9 : bodyStyle === 'pursuit' ? 5 : 7;

    // Shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
    this.roundRect(ctx, -halfW - 1, -halfH + 4, halfW * 2 + 4, halfH * 2, radius);
    ctx.fill();

    // Wheels & Rim finishes
    const wheelRim = WHEEL_OPTIONS.find((w) => w.id === custom.wheelStyle)?.rimHex ?? '#CBD5E1';
    ctx.fillStyle = '#09090B';
    ctx.fillRect(-halfW - 3, -20, 4, 11);
    ctx.fillRect(halfW - 1, -20, 4, 11);
    ctx.fillRect(-halfW - 3, 10, 4, 12);
    ctx.fillRect(halfW - 1, 10, 4, 12);

    ctx.fillStyle = wheelRim;
    ctx.fillRect(-halfW - 2.5, -17, 1.8, 5);
    ctx.fillRect(halfW + 0.7, -17, 1.8, 5);
    ctx.fillRect(-halfW - 2.5, 13, 1.8, 5);
    ctx.fillRect(halfW + 0.7, 13, 1.8, 5);

    // Widebody flares
    if (bodyStyle === 'widebody') {
      ctx.fillStyle = hitFlash ? '#FFFFFF' : custom.paintColor;
      ctx.fillRect(-halfW - 1.5, -21, 3, 13);
      ctx.fillRect(halfW - 1.5, -21, 3, 13);
      ctx.fillRect(-halfW - 1.5, 8, 3, 14);
      ctx.fillRect(halfW - 1.5, 8, 3, 14);
    }

    // Main body shell
    ctx.fillStyle = hitFlash ? '#FFFFFF' : custom.paintColor;
    this.roundRect(ctx, -halfW, -halfH, halfW * 2, halfH * 2, radius);
    ctx.fill();

    // Pursuit bullbar
    if (bodyStyle === 'pursuit') {
      ctx.fillStyle = '#18181B';
      ctx.fillRect(-13, -halfH - 2, 26, 4);
    }

    // Racing Stripes
    if (!hitFlash && custom.stripeStyle !== 'none') {
      ctx.fillStyle = custom.stripeColor;
      if (custom.stripeStyle === 'center_dual') {
        ctx.fillRect(-4.5, -halfH + 1, 3.5, halfH * 2 - 2);
        ctx.fillRect(1, -halfH + 1, 3.5, halfH * 2 - 2);
      } else if (custom.stripeStyle === 'rally_offset') {
        ctx.fillRect(-9, -halfH + 1, 5, halfH * 2 - 2);
        ctx.fillRect(-2.5, -halfH + 1, 2, halfH * 2 - 2);
      } else if (custom.stripeStyle === 'hood_split') {
        ctx.beginPath();
        ctx.moveTo(-7, -halfH + 1);
        ctx.lineTo(7, -halfH + 1);
        ctx.lineTo(4, -9);
        ctx.lineTo(-4, -9);
        ctx.closePath();
        ctx.fill();
      } else if (custom.stripeStyle === 'side_trim') {
        ctx.fillRect(-halfW + 1, -halfH + 8, 2.5, halfH * 2 - 16);
        ctx.fillRect(halfW - 3.5, -halfH + 8, 2.5, halfH * 2 - 16);
      }
    }

    // Cabin / Windshield
    ctx.fillStyle = '#0F172A';
    if (bodyStyle === 'supercar') {
      this.roundRect(ctx, -11, -13, 22, 24, 6);
    } else if (bodyStyle === 'pursuit') {
      this.roundRect(ctx, -12, -11, 24, 26, 4);
    } else {
      this.roundRect(ctx, -11, -11, 22, 22, 4);
    }
    ctx.fill();

    // Roof tone
    ctx.fillStyle = hitFlash ? '#FFFFFF' : 'rgba(255, 255, 255, 0.14)';
    this.roundRect(ctx, -8.5, -4, 17, 12, 3);
    ctx.fill();

    // Supercar mid-engine louvers
    if (bodyStyle === 'supercar' && !hitFlash) {
      ctx.fillStyle = '#09090B';
      ctx.fillRect(-8, 12, 16, 2);
      ctx.fillRect(-7, 16, 14, 2);
    }

    // Pursuit roof strobe bar
    if (bodyStyle === 'pursuit') {
      const strobe = Math.floor(this.globalTime * 10) % 2 === 0;
      ctx.fillStyle = strobe ? '#EF4444' : '#3B82F6';
      ctx.fillRect(-8, -2, 8, 3);
      ctx.fillStyle = strobe ? '#3B82F6' : '#EF4444';
      ctx.fillRect(0, -2, 8, 3);
    }

    // Spoiler Style
    if (custom.spoilerStyle === 'lip') {
      ctx.fillStyle = '#18181B';
      ctx.fillRect(-halfW + 1, halfH - 5, halfW * 2 - 2, 4);
    } else if (custom.spoilerStyle === 'gt_wing') {
      ctx.fillStyle = '#09090B';
      ctx.fillRect(-halfW - 2, halfH - 4, halfW * 2 + 4, 5.5);
      ctx.fillStyle = custom.stripeColor;
      ctx.fillRect(-halfW - 2, halfH - 4, 2.5, 5.5);
      ctx.fillRect(halfW - 0.5, halfH - 4, 2.5, 5.5);
    } else if (custom.spoilerStyle === 'twin_aero') {
      ctx.fillStyle = '#09090B';
      ctx.fillRect(-halfW - 1, halfH - 5, halfW * 2 + 2, 3);
      ctx.fillRect(-halfW - 2, halfH - 1, halfW * 2 + 4, 3);
    }

    // Headlights
    ctx.fillStyle = '#FEF9C3';
    ctx.fillRect(-halfW + 2, -halfH, 6, 3);
    ctx.fillRect(halfW - 8, -halfH, 6, 3);

    // Taillights
    ctx.fillStyle = braking ? '#FF2A2A' : '#DC2626';
    ctx.fillRect(-halfW + 2, halfH - 3, 7, 3);
    ctx.fillRect(halfW - 9, halfH - 3, 7, 3);

    ctx.restore();
  }

  private drawRemoteRacer(
    ctx: CanvasRenderingContext2D,
    remote: SmoothedRemoteRacer,
    playerY: number,
    roadHalf: number,
    entityScale: number
  ): void {
    const spec = getCarSpec(remote.carSpec);
    const custom = sanitizeCustomization(remote.customization, spec.defaultCustomization);
    const deltaKm = remote.renderDistanceKm - this.distanceKm;
    const remoteY = playerY - deltaKm * KM_TO_WORLD_PX;

    if (remoteY >= -70 && remoteY <= this.height + 70) {
      const rx = this.getRoadCenterX(remoteY) + remote.renderXOffset * roadHalf;
      ctx.save();
      ctx.globalAlpha = remote.finished ? 0.45 : 0.9;

      this.drawCustomizedCar(
        ctx,
        rx,
        remoteY,
        0,
        entityScale * 0.95,
        spec.bodyStyle,
        custom,
        false,
        false,
        0,
        false
      );

      if (remote.isNitroActive) {
        ctx.fillStyle = '#F97316';
        ctx.beginPath();
        ctx.ellipse(rx - 6 * entityScale, remoteY + 32 * entityScale, 3.5, 9, 0, 0, Math.PI * 2);
        ctx.ellipse(rx + 6 * entityScale, remoteY + 32 * entityScale, 3.5, 9, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalAlpha = 0.95;
      ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
      const label = `@${remote.username}`;
      const textW = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(12, 14, 18, 0.85)';
      ctx.fillRect(rx - textW * 0.5 - 6, remoteY - 48 * entityScale, textW + 12, 16);
      ctx.fillStyle = '#F5F2EB';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, rx, remoteY - 40 * entityScale);
      ctx.restore();
      return;
    }

    const isAhead = remoteY < -70;
    const edgeY = isAhead ? 74 : this.height - 96;
    const edgeX = this.getRoadCenterX(edgeY) + Math.max(-0.75, Math.min(0.75, remote.renderXOffset)) * roadHalf;
    const gapKm = Math.abs(deltaKm);

    ctx.save();
    ctx.translate(edgeX, edgeY);
    ctx.fillStyle = 'rgba(12, 14, 18, 0.86)';
    ctx.fillRect(-52, -12, 104, 24);
    ctx.strokeStyle = isAhead ? '#F59E0B' : '#94A3B8';
    ctx.lineWidth = 1;
    ctx.strokeRect(-52, -12, 104, 24);

    ctx.font = '600 11px "JetBrains Mono", monospace';
    ctx.fillStyle = isAhead ? '#F59E0B' : '#CBD5E1';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const arrow = isAhead ? '▲' : '▼';
    ctx.fillText(`${arrow} ${remote.username.slice(0, 8)} ${gapKm.toFixed(2)}k`, 0, 0);
    ctx.restore();
  }

  private drawTrafficCar(ctx: CanvasRenderingContext2D, car: TrafficCar, x: number, scale: number): void {
    if (car.kind === 'oncoming' && car.rivalTelegraph > 0) {
      const roadHalf = this.getRoadHalfWidth();
      const warnX = this.getRoadCenterX(44) + car.xOffset * roadHalf;
      const pulse = 0.55 + 0.45 * Math.sin(this.globalTime * 24);
      ctx.save();
      ctx.globalAlpha = pulse;
      ctx.fillStyle = '#EF4444';
      ctx.beginPath();
      ctx.moveTo(warnX, 56);
      ctx.lineTo(warnX - 14, 34);
      ctx.lineTo(warnX + 14, 34);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      return;
    }

    if ((car.kind === 'rival' || car.kind === 'boss') && car.rivalState === 'approaching' && car.rivalTelegraph > 0) {
      const roadHalf = this.getRoadHalfWidth();
      const warnX = this.getRoadCenterX(this.height - 28) + car.xOffset * roadHalf;
      const pulse = 0.55 + 0.45 * Math.sin(this.globalTime * 22);
      ctx.save();
      ctx.globalAlpha = pulse;
      ctx.fillStyle = car.kind === 'boss' ? '#F59E0B' : '#EF4444';
      ctx.beginPath();
      ctx.moveTo(warnX, this.height - 40);
      ctx.lineTo(warnX - 13, this.height - 20);
      ctx.lineTo(warnX + 13, this.height - 20);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.save();
    ctx.translate(x, car.y);
    ctx.scale(scale, scale);
    if (car.spinAngle !== 0) {
      ctx.rotate(car.spinAngle);
    }

    const hw = car.width * 0.5;
    const hh = car.height * 0.5;

    // Oncoming car downward headlight cone
    if (car.kind === 'oncoming') {
      const beamGrad = ctx.createLinearGradient(0, hh, 0, hh + 125);
      beamGrad.addColorStop(0, 'rgba(254, 249, 195, 0.32)');
      beamGrad.addColorStop(1, 'rgba(254, 249, 195, 0)');
      ctx.fillStyle = beamGrad;
      ctx.beginPath();
      ctx.moveTo(-10, hh);
      ctx.lineTo(-32, hh + 125);
      ctx.lineTo(32, hh + 125);
      ctx.lineTo(10, hh);
      ctx.closePath();
      ctx.fill();
    } else if (this.nightBlend > 0.15) {
      const beamGrad = ctx.createLinearGradient(0, -hh, 0, -hh - 85);
      beamGrad.addColorStop(0, `rgba(254, 243, 199, ${(0.22 * this.nightBlend).toFixed(3)})`);
      beamGrad.addColorStop(1, 'rgba(254, 243, 199, 0)');
      ctx.fillStyle = beamGrad;
      ctx.beginPath();
      ctx.moveTo(-9, -hh);
      ctx.lineTo(-24, -hh - 85);
      ctx.lineTo(24, -hh - 85);
      ctx.lineTo(9, -hh);
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    this.roundRect(ctx, -hw + 2, -hh + 4, car.width, car.height, 6);
    ctx.fill();

    ctx.fillStyle = car.hitFlash > 0 ? '#FFFFFF' : car.color;
    this.roundRect(ctx, -hw, -hh, car.width, car.height, 6);
    ctx.fill();

    if (car.kind === 'truck') {
      ctx.fillStyle = car.accentColor;
      this.roundRect(ctx, -hw + 2, -hh + 3, car.width - 4, 18, 4);
      ctx.fill();
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(-hw + 4, -hh + 5, car.width - 8, 7);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
      for (let ry = -hh + 26; ry < hh - 8; ry += 11) {
        ctx.fillRect(-hw + 3, ry, car.width - 6, 3);
      }
    } else {
      ctx.fillStyle = '#0F172A';
      this.roundRect(ctx, -hw + 4, -hh + 14, car.width - 8, 22, 3);
      ctx.fill();
      ctx.fillStyle = car.hitFlash > 0 ? '#FFFFFF' : car.accentColor;
      this.roundRect(ctx, -hw + 6, -hh + 19, car.width - 12, 11, 2);
      ctx.fill();
    }

    if (car.kind === 'rival' || car.kind === 'boss' || car.kind === 'oncoming') {
      if (car.kind === 'boss') {
        ctx.fillStyle = '#F59E0B';
        ctx.fillRect(-5, -hh + 2, 10, car.height - 4);
        ctx.fillStyle = '#18181B';
        ctx.fillRect(-hw - 1, -hh - 3, car.width + 2, 5);
      } else if (car.kind === 'rival') {
        ctx.fillStyle = '#E63946';
        ctx.fillRect(-3, -hh + 1, 6, car.height - 2);
      }
      const strobe = Math.floor(this.globalTime * 14) % 2 === 0;
      ctx.fillStyle = strobe ? '#EF4444' : '#3B82F6';
      ctx.fillRect(-9, -4, 9, 4);
      ctx.fillStyle = strobe ? '#3B82F6' : '#EF4444';
      ctx.fillRect(0, -4, 9, 4);
    }

    if (car.kind === 'oncoming') {
      ctx.fillStyle = '#FEF9C3';
      ctx.fillRect(-hw + 2, hh - 4, 6, 4);
      ctx.fillRect(hw - 8, hh - 4, 6, 4);
    } else {
      ctx.fillStyle = car.brakeFlash > 0 ? '#FF3B30' : '#B91C1C';
      ctx.fillRect(-hw + 2, hh - 4, 6, 3);
      ctx.fillRect(hw - 8, hh - 4, 6, 3);
    }

    if (car.signalDir !== 0 && Math.floor(this.globalTime * 12) % 2 === 0) {
      ctx.fillStyle = '#FBBF24';
      const sx = car.signalDir < 0 ? -hw - 2 : hw - 4;
      ctx.fillRect(sx, -hh + 3, 6, 7);
      ctx.fillRect(sx, hh - 9, 6, 7);
    }

    ctx.restore();
  }

  private drawHazard(ctx: CanvasRenderingContext2D, h: RoadHazard, x: number, scale: number): void {
    ctx.save();
    ctx.translate(x, h.y);
    ctx.scale(scale, scale);
    if (h.kind === 'oil') {
      ctx.fillStyle = '#090D16';
      ctx.beginPath();
      ctx.ellipse(0, 0, h.width * 0.5, h.height * 0.45, 0.25, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(-4, -3, h.width * 0.28, h.height * 0.22, -0.3, 0, Math.PI * 1.4);
      ctx.stroke();
    } else if (h.kind === 'roadblock' && !h.triggered) {
      const hw = h.width * 0.5;
      ctx.fillStyle = '#18181B';
      ctx.fillRect(-hw, -9, h.width, 18);
      for (let bx = -hw + 2; bx < hw - 6; bx += 14) {
        ctx.fillStyle = Math.floor((bx + hw) / 14) % 2 === 0 ? '#EF4444' : '#F8FAFC';
        ctx.fillRect(bx, -6, 10, 12);
      }
      const blink = Math.floor(this.globalTime * 10) % 2 === 0;
      ctx.fillStyle = blink ? '#F59E0B' : '#EF4444';
      ctx.fillRect(-hw + 4, -12, 8, 4);
      ctx.fillRect(hw - 12, -12, 8, 4);
    } else if (!h.triggered) {
      for (const offset of [-11, 0, 11]) {
        ctx.fillStyle = '#EA580C';
        ctx.beginPath();
        ctx.arc(offset, 0, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#F8FAFC';
        ctx.beginPath();
        ctx.arc(offset, 0, 2.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private drawPickup(ctx: CanvasRenderingContext2D, p: RoadPickup, x: number, scale: number): void {
    const bob = Math.sin(p.bobPhase) * 3;
    ctx.save();
    ctx.translate(x, p.y + bob);
    ctx.scale(scale, scale);

    const isNitro = p.kind === 'nitro';
    const ringColor = isNitro ? '#F59E0B' : '#10B981';

    ctx.fillStyle = isNitro ? 'rgba(245, 158, 11, 0.22)' : 'rgba(16, 185, 129, 0.22)';
    ctx.beginPath();
    ctx.arc(0, 0, 18, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#111827';
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(0, -13);
    ctx.lineTo(13, 0);
    ctx.lineTo(0, 13);
    ctx.lineTo(-13, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = ringColor;
    if (isNitro) {
      ctx.beginPath();
      ctx.moveTo(2, -7);
      ctx.lineTo(-4, 1);
      ctx.lineTo(0, 1);
      ctx.lineTo(-2, 7);
      ctx.lineTo(5, -1);
      ctx.lineTo(1, -1);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillRect(-5, -1.8, 10, 3.6);
      ctx.fillRect(-1.8, -5, 3.6, 10);
    }

    ctx.restore();
  }

  private drawSceneryProp(ctx: CanvasRenderingContext2D, prop: SceneryProp, x: number): void {
    ctx.save();
    ctx.translate(x, prop.y);
    ctx.scale(prop.scale, prop.scale);

    if (prop.kind === 'cactus') {
      ctx.fillStyle = '#2D5A27';
      this.roundRect(ctx, -4, -18, 8, 36, 4);
      ctx.fill();
      this.roundRect(ctx, -12, -8, 8, 5, 2);
      ctx.fill();
      this.roundRect(ctx, -12, -16, 5, 12, 2);
      ctx.fill();
      this.roundRect(ctx, 4, -4, 8, 5, 2);
      ctx.fill();
      this.roundRect(ctx, 7, -13, 5, 12, 2);
      ctx.fill();
    } else if (prop.kind === 'rock') {
      ctx.fillStyle = '#5C3A2E';
      ctx.beginPath();
      ctx.moveTo(-16, 8);
      ctx.lineTo(-10, -11);
      ctx.lineTo(6, -14);
      ctx.lineTo(17, 5);
      ctx.lineTo(8, 12);
      ctx.closePath();
      ctx.fill();
    } else if (prop.kind === 'pine') {
      ctx.fillStyle = '#0F3823';
      ctx.beginPath();
      ctx.arc(0, 0, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#185436';
      ctx.beginPath();
      ctx.arc(-2, -2, 13, 0, Math.PI * 2);
      ctx.fill();
    } else if (prop.kind === 'palm') {
      ctx.fillStyle = '#14532D';
      for (let a = 0; a < 5; a++) {
        ctx.save();
        ctx.rotate((a * Math.PI * 2) / 5 + prop.variant);
        ctx.beginPath();
        ctx.ellipse(12, 0, 12, 4, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    } else if (prop.kind === 'lamp') {
      ctx.fillStyle = 'rgba(251, 191, 36, 0.14)';
      ctx.beginPath();
      ctx.arc(0, 0, 26, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FBBF24';
      ctx.beginPath();
      ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = '#334155';
      ctx.fillRect(-7, -7, 14, 14);
      ctx.fillStyle = '#F59E0B';
      ctx.fillRect(-2, -2, 4, 4);
    }

    ctx.restore();
  }

  private roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}
