import {
  BiomeId,
  BodyStyle,
  CarCustomization,
  GameStatus,
  GhostReplay,
  Particle,
  RemoteRacer,
  RoadHazard,
  RoadPickup,
  SceneryProp,
  SkidSegment,
  TrafficCar,
  WHEEL_OPTIONS,
  getCarSpec,
  sanitizeCustomization,
} from './types';

export const KM_TO_WORLD_PX = 6600;

export interface BiomePalette {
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

export const BIOMES: Record<BiomeId, BiomePalette> = {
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

export const SEDAN_COLORS = [
  { body: '#475569', accent: '#94A3B8' },
  { body: '#3B5998', accent: '#93C5FD' },
  { body: '#4D7C5F', accent: '#A7F3D0' },
  { body: '#78716C', accent: '#D6D3D1' },
  { body: '#9F4A3B', accent: '#FDBA74' },
];

export const SPORT_COLORS = [
  { body: '#F59E0B', accent: '#FEF3C7' },
  { body: '#E11D48', accent: '#FFE4E6' },
  { body: '#F8FAFC', accent: '#CBD5E1' },
];

export interface SmoothedRemoteRacer extends RemoteRacer {
  renderXOffset: number;
  renderDistanceKm: number;
}

export interface RenderRainDrop {
  x: number;
  y: number;
  len: number;
  speed: number;
}

export interface InterpolatedGhostSample {
  xOffset: number;
  distanceKm: number;
  isNitro: boolean;
}

export interface RenderFrameState {
  width: number;
  height: number;
  biomeId: BiomeId;
  roadHalf: number;
  entityScale: number;
  shakeMag: number;
  worldDistancePx: number;
  distanceKm: number;
  globalTime: number;
  raceElapsed: number;
  status: GameStatus;
  isMultiplayer: boolean;
  isNitroActive: boolean;
  playerSpeedKmh: number;
  playerY: number;
  playerXOffset: number;
  playerYaw: number;
  playerBodyStyle: BodyStyle;
  playerCustomization: CarCustomization;
  playerHitFlash: number;
  playerSquash: number;
  braking: boolean;
  invulnTimer: number;
  nightBlend: number;
  duskBlend: number;
  rainBlend: number;
  dustBlend: number;
  rainDrops: RenderRainDrop[];
  skids: SkidSegment[];
  hazards: RoadHazard[];
  pickups: RoadPickup[];
  traffic: TrafficCar[];
  scenery: SceneryProp[];
  particles: Particle[];
  remoteRacers: SmoothedRemoteRacer[];
  ghostEnabled: boolean;
  ghostReplay: GhostReplay | null;
  ghostSample: InterpolatedGhostSample | null;
  getRoadCenterX: (y: number) => number;
}

export function renderGameFrame(ctx: CanvasRenderingContext2D, state: RenderFrameState): void {
  const biome = BIOMES[state.biomeId];
  const { roadHalf, entityScale } = state;

  ctx.save();

  if (state.shakeMag > 0.25) {
    const sx = (Math.random() - 0.5) * state.shakeMag;
    const sy = (Math.random() - 0.5) * state.shakeMag;
    ctx.translate(sx, sy);
  }

  ctx.fillStyle = biome.ground;
  ctx.fillRect(-20, -20, state.width + 40, state.height + 40);

  const stripeSpacing = 140;
  const stripeOffset = state.worldDistancePx % (stripeSpacing * 2);
  ctx.fillStyle = biome.groundStripe;
  for (
    let y = -stripeSpacing * 2 + stripeOffset;
    y < state.height + stripeSpacing;
    y += stripeSpacing * 2
  ) {
    ctx.fillRect(0, y, state.width, stripeSpacing);
  }

  const sliceH = 14;
  const steps = Math.ceil(state.height / sliceH) + 2;
  const shoulderPad = Math.round(14 * entityScale);

  ctx.fillStyle = biome.asphaltEdge;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const y = i * sliceH;
    const cx = state.getRoadCenterX(y);
    if (i === 0) ctx.moveTo(cx - roadHalf - shoulderPad, y);
    else ctx.lineTo(cx - roadHalf - shoulderPad, y);
  }
  for (let i = steps; i >= 0; i--) {
    const y = i * sliceH;
    const cx = state.getRoadCenterX(y);
    ctx.lineTo(cx + roadHalf + shoulderPad, y);
  }
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = biome.asphalt;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const y = i * sliceH;
    const cx = state.getRoadCenterX(y);
    if (i === 0) ctx.moveTo(cx - roadHalf, y);
    else ctx.lineTo(cx - roadHalf, y);
  }
  for (let i = steps; i >= 0; i--) {
    const y = i * sliceH;
    const cx = state.getRoadCenterX(y);
    ctx.lineTo(cx + roadHalf, y);
  }
  ctx.closePath();
  ctx.fill();

  const curbStep = 36;
  const curbPhase = state.worldDistancePx % (curbStep * 2);
  const curbW = Math.round(9 * entityScale);
  for (let y = -curbStep * 2 + curbPhase; y < state.height + curbStep; y += curbStep) {
    const idx = Math.floor((y - curbPhase) / curbStep);
    const isA = ((idx % 2) + 2) % 2 === 0;
    ctx.fillStyle = isA ? biome.curbA : biome.curbB;

    const cxTop = state.getRoadCenterX(y);
    const cxBot = state.getRoadCenterX(y + curbStep);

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
      const cx = state.getRoadCenterX(y) + offset;
      if (i === 0) ctx.moveTo(cx, y);
      else ctx.lineTo(cx, y);
    }
    ctx.stroke();
  }

  const dashLen = 44;
  const dashGap = 48;
  const dashPeriod = dashLen + dashGap;
  const dashOffset = state.worldDistancePx % dashPeriod;
  ctx.fillStyle = biome.laneLine;

  for (const laneNorm of [-0.5, 0.5]) {
    for (let y = -dashPeriod + dashOffset; y < state.height + dashPeriod; y += dashPeriod) {
      const cxTop = state.getRoadCenterX(y) + laneNorm * roadHalf;
      const cxBot = state.getRoadCenterX(y + dashLen) + laneNorm * roadHalf;
      ctx.beginPath();
      ctx.moveTo(cxTop - 1.8, y);
      ctx.lineTo(cxTop + 1.8, y);
      ctx.lineTo(cxBot + 1.8, y + dashLen);
      ctx.lineTo(cxBot - 1.8, y + dashLen);
      ctx.closePath();
      ctx.fill();
    }
  }

  for (const s of state.skids) {
    if (s.alpha <= 0.01) continue;
    ctx.strokeStyle = `rgba(10, 10, 12, ${s.alpha})`;
    ctx.lineWidth = s.width;
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.lineTo(s.x2, s.y2);
    ctx.stroke();
  }

  for (const h of state.hazards) {
    const hx = state.getRoadCenterX(h.y) + h.xOffset * roadHalf;
    drawHazard(ctx, h, hx, entityScale, state.globalTime);
  }

  for (const p of state.pickups) {
    if (p.collected) continue;
    const px = state.getRoadCenterX(p.y) + p.xOffset * roadHalf;
    drawPickup(ctx, p, px, entityScale);
  }

  for (const car of state.traffic) {
    const cx = state.getRoadCenterX(car.y) + car.xOffset * roadHalf;
    drawTrafficCar(ctx, car, cx, entityScale, state);
  }

  const playerY = state.playerY;
  if (!state.isMultiplayer && state.ghostEnabled && state.ghostReplay && state.status === 'PLAYING') {
    drawGhostCar(ctx, playerY, roadHalf, entityScale, state);
  }

  if (state.isMultiplayer && (state.status === 'PLAYING' || state.status === 'MP_WAITING')) {
    for (const remote of state.remoteRacers) {
      drawRemoteRacer(ctx, remote, playerY, roadHalf, entityScale, state);
    }
  }

  const playerX = state.getRoadCenterX(playerY) + state.playerXOffset * roadHalf;
  const blinkHide = state.invulnTimer > 0 && Math.floor(state.invulnTimer * 18) % 2 === 0;
  const headlightBoost = 1 + state.nightBlend * 1.15 + state.duskBlend * 0.45;
  if (!blinkHide && state.status !== 'MP_WAITING') {
    drawCustomizedCar(
      ctx,
      playerX,
      playerY,
      state.playerYaw,
      entityScale,
      state.playerBodyStyle,
      state.playerCustomization,
      state.playerHitFlash > 0,
      state.braking,
      state.playerSquash,
      true,
      headlightBoost,
      state.globalTime
    );
  }

  for (const prop of state.scenery) {
    const roadEdge = state.getRoadCenterX(prop.y) + prop.side * (roadHalf + shoulderPad);
    const px = roadEdge + prop.side * prop.offsetFromEdge;
    drawSceneryProp(ctx, prop, px);
  }

  for (const p of state.particles) {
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

  if (state.status === 'PLAYING' && (state.isNitroActive || state.playerSpeedKmh > 255)) {
    const intensity = state.isNitroActive ? 0.28 : 0.12;
    ctx.strokeStyle = `rgba(245, 242, 235, ${intensity})`;
    ctx.lineWidth = 1.5;
    for (let i = 0; i < 12; i++) {
      const side = i % 2 === 0 ? 0 : 1;
      const lx = side === 0 ? 18 + ((i * 19) % 130) : state.width - 18 - ((i * 23) % 130);
      const ly = ((state.globalTime * 1900 + i * 137) % (state.height + 160)) - 80;
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(lx, ly + 68);
      ctx.stroke();
    }
  }

  if (state.duskBlend > 0.02) {
    const duskGrad = ctx.createLinearGradient(0, 0, 0, state.height);
    duskGrad.addColorStop(0, `rgba(180, 68, 28, ${(0.22 * state.duskBlend).toFixed(3)})`);
    duskGrad.addColorStop(1, `rgba(28, 12, 28, ${(0.18 * state.duskBlend).toFixed(3)})`);
    ctx.fillStyle = duskGrad;
    ctx.fillRect(0, 0, state.width, state.height);
  }
  if (state.nightBlend > 0.02) {
    ctx.fillStyle = `rgba(4, 7, 16, ${(0.42 * state.nightBlend).toFixed(3)})`;
    ctx.fillRect(0, 0, state.width, state.height);
  }

  if (state.rainBlend > 0.04) {
    ctx.save();
    ctx.strokeStyle = `rgba(186, 230, 253, ${(0.34 * state.rainBlend).toFixed(3)})`;
    ctx.lineWidth = 1.2;
    for (const drop of state.rainDrops) {
      ctx.beginPath();
      ctx.moveTo(drop.x, drop.y);
      ctx.lineTo(drop.x - 5, drop.y + drop.len);
      ctx.stroke();
    }
    ctx.restore();
  }

  if (state.dustBlend > 0.04) {
    const dustGrad = ctx.createLinearGradient(0, 0, state.width, state.height);
    dustGrad.addColorStop(0, `rgba(217, 119, 6, ${(0.18 * state.dustBlend).toFixed(3)})`);
    dustGrad.addColorStop(1, `rgba(120, 53, 15, ${(0.14 * state.dustBlend).toFixed(3)})`);
    ctx.fillStyle = dustGrad;
    ctx.fillRect(0, 0, state.width, state.height);
  }

  const grad = ctx.createLinearGradient(0, 0, 0, state.height * 0.45);
  grad.addColorStop(0, biome.fogTint);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, state.width, state.height * 0.45);

  ctx.restore();
}

function drawGhostCar(
  ctx: CanvasRenderingContext2D,
  playerY: number,
  roadHalf: number,
  entityScale: number,
  state: RenderFrameState
): void {
  if (!state.ghostReplay || !state.ghostSample) return;
  const deltaKm = state.ghostSample.distanceKm - state.distanceKm;
  const ghostY = playerY - deltaKm * KM_TO_WORLD_PX;

  if (ghostY >= -70 && ghostY <= state.height + 70) {
    const gx = state.getRoadCenterX(ghostY) + state.ghostSample.xOffset * roadHalf;
    const spec = getCarSpec(state.ghostReplay.carSpec);
    const custom = sanitizeCustomization(state.ghostReplay.customization, spec.defaultCustomization);
    ctx.save();
    ctx.globalAlpha = 0.36;
    drawCustomizedCar(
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
      1,
      state.globalTime
    );
    ctx.globalAlpha = 0.85;
    ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
    const label = `GHOST · @${state.ghostReplay.username.slice(0, 10)}`;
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

function drawCustomizedCar(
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
  headlightIntensity: number,
  globalTime: number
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

  ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
  roundRect(ctx, -halfW - 1, -halfH + 4, halfW * 2 + 4, halfH * 2, radius);
  ctx.fill();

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

  if (bodyStyle === 'widebody') {
    ctx.fillStyle = hitFlash ? '#FFFFFF' : custom.paintColor;
    ctx.fillRect(-halfW - 1.5, -21, 3, 13);
    ctx.fillRect(halfW - 1.5, -21, 3, 13);
    ctx.fillRect(-halfW - 1.5, 8, 3, 14);
    ctx.fillRect(halfW - 1.5, 8, 3, 14);
  }

  ctx.fillStyle = hitFlash ? '#FFFFFF' : custom.paintColor;
  roundRect(ctx, -halfW, -halfH, halfW * 2, halfH * 2, radius);
  ctx.fill();

  if (bodyStyle === 'pursuit') {
    ctx.fillStyle = '#18181B';
    ctx.fillRect(-13, -halfH - 2, 26, 4);
  }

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

  ctx.fillStyle = '#0F172A';
  if (bodyStyle === 'supercar') {
    roundRect(ctx, -11, -13, 22, 24, 6);
  } else if (bodyStyle === 'pursuit') {
    roundRect(ctx, -12, -11, 24, 26, 4);
  } else {
    roundRect(ctx, -11, -11, 22, 22, 4);
  }
  ctx.fill();

  ctx.fillStyle = hitFlash ? '#FFFFFF' : 'rgba(255, 255, 255, 0.14)';
  roundRect(ctx, -8.5, -4, 17, 12, 3);
  ctx.fill();

  if (bodyStyle === 'supercar' && !hitFlash) {
    ctx.fillStyle = '#09090B';
    ctx.fillRect(-8, 12, 16, 2);
    ctx.fillRect(-7, 16, 14, 2);
  }

  if (bodyStyle === 'pursuit') {
    const strobe = Math.floor(globalTime * 10) % 2 === 0;
    ctx.fillStyle = strobe ? '#EF4444' : '#3B82F6';
    ctx.fillRect(-8, -2, 8, 3);
    ctx.fillStyle = strobe ? '#3B82F6' : '#EF4444';
    ctx.fillRect(0, -2, 8, 3);
  }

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

  ctx.fillStyle = '#FEF9C3';
  ctx.fillRect(-halfW + 2, -halfH, 6, 3);
  ctx.fillRect(halfW - 8, -halfH, 6, 3);

  ctx.fillStyle = braking ? '#FF2A2A' : '#DC2626';
  ctx.fillRect(-halfW + 2, halfH - 3, 7, 3);
  ctx.fillRect(halfW - 9, halfH - 3, 7, 3);

  ctx.restore();
}

function drawRemoteRacer(
  ctx: CanvasRenderingContext2D,
  remote: SmoothedRemoteRacer,
  playerY: number,
  roadHalf: number,
  entityScale: number,
  state: RenderFrameState
): void {
  const spec = getCarSpec(remote.carSpec);
  const custom = sanitizeCustomization(remote.customization, spec.defaultCustomization);
  const deltaKm = remote.renderDistanceKm - state.distanceKm;
  const remoteY = playerY - deltaKm * KM_TO_WORLD_PX;

  if (remoteY >= -70 && remoteY <= state.height + 70) {
    const rx = state.getRoadCenterX(remoteY) + remote.renderXOffset * roadHalf;
    ctx.save();
    ctx.globalAlpha = remote.finished ? 0.45 : 0.9;

    drawCustomizedCar(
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
      false,
      1,
      state.globalTime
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
  const edgeY = isAhead ? 74 : state.height - 96;
  const edgeX =
    state.getRoadCenterX(edgeY) +
    Math.max(-0.75, Math.min(0.75, remote.renderXOffset)) * roadHalf;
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

function drawTrafficCar(
  ctx: CanvasRenderingContext2D,
  car: TrafficCar,
  x: number,
  scale: number,
  state: RenderFrameState
): void {
  if (car.kind === 'oncoming' && car.rivalTelegraph > 0) {
    const warnX = state.getRoadCenterX(44) + car.xOffset * state.roadHalf;
    const pulse = 0.55 + 0.45 * Math.sin(state.globalTime * 24);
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

  if (
    (car.kind === 'rival' || car.kind === 'boss') &&
    car.rivalState === 'approaching' &&
    car.rivalTelegraph > 0
  ) {
    const warnX = state.getRoadCenterX(state.height - 28) + car.xOffset * state.roadHalf;
    const pulse = 0.55 + 0.45 * Math.sin(state.globalTime * 22);
    ctx.save();
    ctx.globalAlpha = pulse;
    ctx.fillStyle = car.kind === 'boss' ? '#F59E0B' : '#EF4444';
    ctx.beginPath();
    ctx.moveTo(warnX, state.height - 40);
    ctx.lineTo(warnX - 13, state.height - 20);
    ctx.lineTo(warnX + 13, state.height - 20);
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
  } else if (state.nightBlend > 0.15) {
    const beamGrad = ctx.createLinearGradient(0, -hh, 0, -hh - 85);
    beamGrad.addColorStop(0, `rgba(254, 243, 199, ${(0.22 * state.nightBlend).toFixed(3)})`);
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
  roundRect(ctx, -hw + 2, -hh + 4, car.width, car.height, 6);
  ctx.fill();

  ctx.fillStyle = car.hitFlash > 0 ? '#FFFFFF' : car.color;
  roundRect(ctx, -hw, -hh, car.width, car.height, 6);
  ctx.fill();

  if (car.kind === 'truck') {
    ctx.fillStyle = car.accentColor;
    roundRect(ctx, -hw + 2, -hh + 3, car.width - 4, 18, 4);
    ctx.fill();
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(-hw + 4, -hh + 5, car.width - 8, 7);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    for (let ry = -hh + 26; ry < hh - 8; ry += 11) {
      ctx.fillRect(-hw + 3, ry, car.width - 6, 3);
    }
  } else {
    ctx.fillStyle = '#0F172A';
    roundRect(ctx, -hw + 4, -hh + 14, car.width - 8, 22, 3);
    ctx.fill();
    ctx.fillStyle = car.hitFlash > 0 ? '#FFFFFF' : car.accentColor;
    roundRect(ctx, -hw + 6, -hh + 19, car.width - 12, 11, 2);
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
    const strobe = Math.floor(state.globalTime * 14) % 2 === 0;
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

  if (car.signalDir !== 0 && Math.floor(state.globalTime * 12) % 2 === 0) {
    ctx.fillStyle = '#FBBF24';
    const sx = car.signalDir < 0 ? -hw - 2 : hw - 4;
    ctx.fillRect(sx, -hh + 3, 6, 7);
    ctx.fillRect(sx, hh - 9, 6, 7);
  }

  ctx.restore();
}

function drawHazard(
  ctx: CanvasRenderingContext2D,
  h: RoadHazard,
  x: number,
  scale: number,
  globalTime: number
): void {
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
    const blink = Math.floor(globalTime * 10) % 2 === 0;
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

function drawPickup(ctx: CanvasRenderingContext2D, p: RoadPickup, x: number, scale: number): void {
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

function drawSceneryProp(ctx: CanvasRenderingContext2D, prop: SceneryProp, x: number): void {
  ctx.save();
  ctx.translate(x, prop.y);
  ctx.scale(prop.scale, prop.scale);

  if (prop.kind === 'cactus') {
    ctx.fillStyle = '#2D5A27';
    roundRect(ctx, -4, -18, 8, 36, 4);
    ctx.fill();
    roundRect(ctx, -12, -8, 8, 5, 2);
    ctx.fill();
    roundRect(ctx, -12, -16, 5, 12, 2);
    ctx.fill();
    roundRect(ctx, 4, -4, 8, 5, 2);
    ctx.fill();
    roundRect(ctx, 7, -13, 5, 12, 2);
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

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
