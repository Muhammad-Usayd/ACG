import type { ApiErrorCode } from '../src/game/errorCodes.ts';

export interface ServerMetricsSnapshot {
  settlements: {
    attempted: number;
    succeeded: number;
    failed: number;
    successRatePct: number;
  };
  tokenRejections: Record<string, number>;
  races: {
    recorded: number;
    avgDurationMs: number;
  };
  multiplayer: {
    disconnectsWhileRacing: number;
    matchesCompleted: number;
    disconnectRatePct: number;
  };
}

let settlementSucceeded = 0;
let settlementFailed = 0;
const tokenRejections = new Map<string, number>();
let raceDurationTotalMs = 0;
let raceDurationCount = 0;
let mpDisconnectsWhileRacing = 0;
let mpMatchesCompleted = 0;

export function recordSettlementOutcome(succeeded: boolean, code?: ApiErrorCode | string): void {
  if (succeeded) {
    settlementSucceeded += 1;
  } else {
    settlementFailed += 1;
    if (code) {
      recordTokenRejection(code);
    }
  }
}

export function recordTokenRejection(reason: ApiErrorCode | string): void {
  const key = String(reason || 'UNKNOWN');
  tokenRejections.set(key, (tokenRejections.get(key) ?? 0) + 1);
}

export function recordRaceDuration(elapsedMs: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return;
  raceDurationTotalMs += Math.round(elapsedMs);
  raceDurationCount += 1;
}

export function recordMpDisconnect(): void {
  mpDisconnectsWhileRacing += 1;
}

export function recordMpMatchCompleted(): void {
  mpMatchesCompleted += 1;
}

export function getServerMetricsSnapshot(): ServerMetricsSnapshot {
  const attempted = settlementSucceeded + settlementFailed;
  const successRatePct =
    attempted > 0 ? Number(((settlementSucceeded / attempted) * 100).toFixed(2)) : 100;
  const avgDurationMs =
    raceDurationCount > 0 ? Math.round(raceDurationTotalMs / raceDurationCount) : 0;
  const totalMpSamples = mpMatchesCompleted + mpDisconnectsWhileRacing;
  const disconnectRatePct =
    totalMpSamples > 0
      ? Number(((mpDisconnectsWhileRacing / totalMpSamples) * 100).toFixed(2))
      : 0;

  return {
    settlements: {
      attempted,
      succeeded: settlementSucceeded,
      failed: settlementFailed,
      successRatePct,
    },
    tokenRejections: Object.fromEntries(tokenRejections.entries()),
    races: {
      recorded: raceDurationCount,
      avgDurationMs,
    },
    multiplayer: {
      disconnectsWhileRacing: mpDisconnectsWhileRacing,
      matchesCompleted: mpMatchesCompleted,
      disconnectRatePct,
    },
  };
}

export function resetServerMetricsForTests(): void {
  settlementSucceeded = 0;
  settlementFailed = 0;
  tokenRejections.clear();
  raceDurationTotalMs = 0;
  raceDurationCount = 0;
  mpDisconnectsWhileRacing = 0;
  mpMatchesCompleted = 0;
}
