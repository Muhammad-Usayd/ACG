import { CarCustomization, CarSpecId } from './vehicles';
import type {
  CarUpgrades,
  CloudGarageState,
  DriverStats,
  GhostReplay,
  GhostSample,
  MissionProgressView,
  ModeBestScores,
  RunSettlementResult,
  SoloGameMode,
} from './progression';

export type {
  BodyStyle,
  CarClassId,
  CarCustomization,
  CarSpec,
  SpoilerStyle,
  StripeStyle,
  WheelStyle,
} from './vehicles';
export {
  CAR_CLASSES,
  CAR_SPECS,
  MIN_SPEED_LIMIT_KMH,
  PAINT_SWATCHES,
  SPOILER_OPTIONS,
  STARTER_CAR_IDS,
  STRIPE_COLORS,
  STRIPE_OPTIONS,
  VALID_CAR_IDS,
  WHEEL_OPTIONS,
  getCarSpec,
  getCarUnlockCost,
  getEffectiveMaxSpeedKmh,
  isStarterCar,
  sanitizeCustomization,
} from './vehicles';

export type {
  CareerRankTier,
  CarUpgrades,
  CloudGarageState,
  DriverStats,
  GhostReplay,
  GhostSample,
  MissionCadence,
  MissionDef,
  MissionProgressView,
  ModeBestScores,
  RunSettlementResult,
  SoloGameMode,
  UpgradeKey,
} from './progression';
export {
  CAREER_RANKS,
  DEFAULT_CAR_UPGRADES,
  EMPTY_DRIVER_STATS,
  EMPTY_MODE_BEST_SCORES,
  GRANDMASTER_MODE_TARGETS,
  GRANDMASTER_RANK,
  MAX_UPGRADE_STAGE,
  MISSION_CATALOG,
  UPGRADE_COSTS,
  UPGRADE_DEFS,
  VALID_GAME_MODES,
  computeRunRewards,
  computeUpgradedSpec,
  getCareerRankInfo,
  getDailyPeriodKey,
  getNextUpgradeCost,
  getWeeklyPeriodKey,
  hasMetGrandmasterScore,
  isGrandmasterEligible,
  sanitizeGarageState,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from './progression';

export type GameStatus = 'TITLE' | 'PLAYING' | 'PAUSED' | 'GAME_OVER' | 'MP_WAITING';

export type { CarSpecId } from './vehicles';
export type { ApiErrorCode, ApiErrorPayload } from './errorCodes';
export { formatRunErrorMessage, isRetryableRunError } from './errorCodes';

export type DeviceMode = 'auto' | 'mobile' | 'desktop';

export interface SoloGameModeInfo {
  id: SoloGameMode;
  label: string;
  shortNote: string;
  description: string;
}

export const SOLO_GAME_MODES: SoloGameModeInfo[] = [
  {
    id: 'classic',
    label: 'Classic',
    shortNote: '45s Sectors',
    description: 'Original arcade rules. Beat the sector clock, chain near-misses, and take down rivals.',
  },
  {
    id: 'blitz',
    label: 'Turbo Blitz',
    shortNote: '1.35x · Fast Nitro',
    description: '+15% top speed, rapid Nitro recharge, denser traffic, and a tight 35s clock for 1.35x points.',
  },
  {
    id: 'endless',
    label: 'Endless',
    shortNote: 'No Timer',
    description: 'No sector countdown clock. Push through endless biomes for as long as your armor holds.',
  },
  {
    id: 'hardcore',
    label: 'Hardcore',
    shortNote: '1 Armor · 1.6x',
    description: 'Heavy traffic, aggressive rivals, and a single armor point. One crash ends the run.',
  },
];

export interface UserSettings {
  soloMode: SoloGameMode;
  isMuted: boolean;
  autoAccelerate: boolean;
  tiltEnabled: boolean;
  hapticsEnabled: boolean;
  ghostEnabled: boolean;
}

export interface AuthUser {
  id: number;
  username: string;
  avatar?: string | null;
  credits?: number;
  careerXp?: number;
  stats?: DriverStats;
  garage?: CloudGarageState;
  missions?: MissionProgressView[];
  modeBestScores?: ModeBestScores;
  isGrandmaster?: boolean;
  isFounder?: boolean;
  settings?: UserSettings | null;
}

export type BiomeId = 'canyon' | 'pine' | 'coast' | 'industrial';
export type TimeOfDay = 'day' | 'dusk' | 'night';
export type WeatherKind = 'clear' | 'rain' | 'dust';

export interface RaceFeedItem {
  id: string;
  text: string;
  tone: 'amber' | 'crimson' | 'emerald' | 'slate';
  at: number;
}

export interface RemoteRacer {
  userId: number;
  username: string;
  carSpec: CarSpecId;
  customization?: CarCustomization;
  upgrades?: CarUpgrades;
  xOffset: number;
  distanceKm: number;
  speedKmh: number;
  score: number;
  armor: number;
  isNitroActive: boolean;
  finished: boolean;
  wrecked: boolean;
}

export interface HudSnapshot {
  status: GameStatus;
  gameMode: SoloGameMode;
  carSpec: CarSpecId;
  score: number;
  highScore: number;
  speedKmh: number;
  nitro: number; // 0..100
  isNitroActive: boolean;
  armor: number;
  maxArmor: number;
  timeLeft: number;
  sector: number;
  biome: BiomeId;
  timeOfDay: TimeOfDay;
  weather: WeatherKind;
  distanceKm: number;
  combo: number;
  comboTimer: number; // 0..1 normalized
  nearMissCount: number;
  takedowns: number;
  bossesDefeated: number;
  bossActive: boolean;
  bossHp: number;
  bossMaxHp: number;
  ghostEnabled: boolean;
  ghostLabel: string | null;
  ghostGapKm: number | null;
  peakSpeedKmh: number;
  sectorBanner: string | null;
  calloutText: string | null;
  calloutTone: 'amber' | 'crimson' | 'emerald';
  isNewBest: boolean;
  isMultiplayer: boolean;
  multiplayerRank: number;
  multiplayerTotal: number;
}

export interface InputState {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  nitro: boolean;
  tiltSteer?: number; // -1..1 analog tilt override on mobile
}

export type TrafficKind = 'sedan' | 'sport' | 'truck' | 'rival' | 'boss' | 'oncoming';

export interface TrafficCar {
  id: number;
  kind: TrafficKind;
  lane: number; // 0..3 target lane
  xOffset: number; // normalized road offset (-1..1 across road width)
  targetXOffset: number;
  y: number; // screen/world y relative to camera
  width: number;
  height: number;
  speedKmh: number;
  baseSpeedKmh: number;
  color: string;
  accentColor: string;
  // Windup / telegraphs
  signalDir: -1 | 0 | 1; // blinking turn indicator before lane change
  signalTimer: number;
  brakeFlash: number;
  // Rival / Boss interceptor behavior
  rivalState: 'approaching' | 'stalking' | 'ramming' | 'spun_out';
  rivalTelegraph: number;
  bossHp?: number;
  bossMaxHp?: number;
  spinAngle: number;
  spinVel: number;
  nearMissed: boolean;
  hitFlash: number;
  passed: boolean;
}

export type PickupKind = 'nitro' | 'repair' | 'checkpoint_bonus';

export interface RoadPickup {
  id: number;
  kind: PickupKind;
  xOffset: number;
  y: number;
  bobPhase: number;
  collected: boolean;
}

export type HazardKind = 'oil' | 'cones' | 'roadblock';

export interface RoadHazard {
  id: number;
  kind: HazardKind;
  xOffset: number;
  y: number;
  width: number;
  height: number;
  triggered: boolean;
}

export interface Particle {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
  alpha: number;
  kind: 'spark' | 'smoke' | 'flame' | 'debris';
}

export interface SkidSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  alpha: number;
  width: number;
}

export interface SceneryProp {
  side: -1 | 1;
  offsetFromEdge: number; // px outside road shoulder
  y: number;
  kind: 'cactus' | 'rock' | 'pine' | 'lamp' | 'palm' | 'pylon' | 'sign';
  scale: number;
  variant: number;
}

export interface RoomPlayer {
  userId: number;
  username: string;
  avatar?: string | null;
  carSpec: CarSpecId;
  customization?: CarCustomization;
  upgrades?: CarUpgrades;
  isFounder?: boolean;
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

export interface RoomSnapshot {
  code: string;
  hostUserId: number;
  status: 'LOBBY' | 'COUNTDOWN' | 'RACING' | 'FINISHED';
  gameMode: SoloGameMode;
  isPublic: boolean;
  trackSeed: number;
  countdownValue: number;
  players: RoomPlayer[];
  feed?: RaceFeedItem[];
}

export interface MultiplayerStanding {
  rank: number;
  userId: number;
  username: string;
  isFounder?: boolean;
  carSpec: CarSpecId;
  score: number;
  distanceKm: number;
  peakSpeedKmh: number;
  nearMissCount: number;
  takedowns: number;
  sector: number;
  wrecked: boolean;
}

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  username: string;
  avatar?: string | null;
  carSpec: CarSpecId;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  mode: 'solo' | 'multiplayer';
  gameMode: SoloGameMode;
  careerXp?: number;
  isGrandmaster?: boolean;
  isFounder?: boolean;
  createdAt: number;
}
