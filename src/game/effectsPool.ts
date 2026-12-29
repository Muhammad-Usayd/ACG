import type { Particle, SkidSegment } from './types';

export const MAX_PARTICLES = 180;
export const MAX_SKIDS = 140;

export interface RainDrop {
  x: number;
  y: number;
  len: number;
  speed: number;
}

export class EffectsPool {
  public readonly particles: Particle[] = [];
  public readonly skids: SkidSegment[] = [];
  public rainDrops: RainDrop[] = [];
  private skidIndex = 0;

  constructor() {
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
  }

  public reset(): void {
    for (const p of this.particles) p.active = false;
    for (const s of this.skids) s.alpha = 0;
    this.skidIndex = 0;
  }

  public seedRainDrops(width: number, height: number): void {
    this.rainDrops = [];
    for (let i = 0; i < 65; i++) {
      this.rainDrops.push({
        x: Math.random() * (width + 180),
        y: Math.random() * (height + 40) - 20,
        len: 12 + Math.random() * 14,
        speed: 820 + Math.random() * 400,
      });
    }
  }

  public resizeRainDrops(prevW: number, prevH: number, width: number, height: number): void {
    if (this.rainDrops.length === 0) {
      this.seedRainDrops(width, height);
      return;
    }
    if (prevW === width && prevH === height) return;
    const scaleX = width / Math.max(1, prevW);
    const scaleY = height / Math.max(1, prevH);
    for (const drop of this.rainDrops) {
      drop.x = Math.max(0, Math.min(width + 180, drop.x * scaleX));
      drop.y = Math.max(-20, Math.min(height + 20, drop.y * scaleY));
    }
  }

  public updateRain(rainBlend: number, width: number, height: number, dt: number): void {
    if (rainBlend <= 0.05) return;
    for (const drop of this.rainDrops) {
      drop.x -= 160 * dt;
      drop.y += drop.speed * dt;
      if (drop.y > height + 20) {
        drop.y = -20;
        drop.x = Math.random() * (width + 180);
      }
    }
  }

  public spawnParticle(
    x: number,
    y: number,
    vx: number,
    vy: number,
    life: number,
    size: number,
    color: string,
    alpha: number,
    kind: Particle['kind']
  ): boolean {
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
        return true;
      }
    }
    return false;
  }

  public spawnBurst(
    x: number,
    y: number,
    color: string,
    count: number,
    kind: Particle['kind']
  ): void {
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

  public addSkid(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    alpha: number,
    entityScale: number
  ): void {
    const s = this.skids[this.skidIndex];
    s.x1 = x1;
    s.y1 = y1;
    s.x2 = x2;
    s.y2 = y2;
    s.alpha = alpha;
    s.width = 4.5 * entityScale;
    this.skidIndex = (this.skidIndex + 1) % MAX_SKIDS;
  }

  public update(worldSpeedPx: number, dt: number): void {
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
}
