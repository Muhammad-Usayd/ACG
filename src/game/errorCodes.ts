export type ApiErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_INVALID'
  | 'CSRF_REJECTED'
  | 'RATE_LIMITED'
  | 'DB_UNAVAILABLE'
  | 'RUN_TOKEN_MISSING'
  | 'RUN_TOKEN_INVALID'
  | 'RUN_TOKEN_REPLACED'
  | 'RUN_TOKEN_EXPIRED'
  | 'RUN_TOO_SHORT'
  | 'RUN_OWNER_MISMATCH'
  | 'CAR_MISMATCH'
  | 'CAR_LOCKED'
  | 'MODE_MISMATCH'
  | 'UPGRADES_MISMATCH'
  | 'TELEMETRY_BOUNDS'
  | 'GHOST_INVALID'
  | 'ALREADY_SETTLED'
  | 'ROOM_MISMATCH'
  | 'MULTIPLAYER_UNVERIFIED'
  | 'USER_NOT_FOUND'
  | 'NETWORK_OFFLINE'
  | 'SERVER_ERROR';

export interface ApiErrorPayload {
  error: string;
  code?: ApiErrorCode;
}

const NON_RETRYABLE_RUN_CODES = new Set<ApiErrorCode>([
  'AUTH_REQUIRED',
  'RUN_TOKEN_MISSING',
  'RUN_TOKEN_INVALID',
  'RUN_TOKEN_REPLACED',
  'RUN_TOKEN_EXPIRED',
  'RUN_TOO_SHORT',
  'RUN_OWNER_MISMATCH',
  'CAR_MISMATCH',
  'CAR_LOCKED',
  'MODE_MISMATCH',
  'UPGRADES_MISMATCH',
  'TELEMETRY_BOUNDS',
  'GHOST_INVALID',
  'ALREADY_SETTLED',
  'ROOM_MISMATCH',
  'MULTIPLAYER_UNVERIFIED',
]);

export function isRetryableRunError(code?: ApiErrorCode | null): boolean {
  if (!code) return true;
  return !NON_RETRYABLE_RUN_CODES.has(code);
}

export function formatRunErrorMessage(
  code?: ApiErrorCode | null,
  fallback?: string | null
): string {
  switch (code) {
    case 'NETWORK_OFFLINE':
      return 'You appear to be offline. Progress and leaderboard scores cannot be saved right now.';
    case 'RUN_TOKEN_REPLACED':
      return 'This run was superseded by a newer run or tab, so it was marked unranked.';
    case 'RUN_TOKEN_EXPIRED':
      return 'This run session expired before finishing, so rewards were not saved.';
    case 'RUN_TOKEN_MISSING':
    case 'RUN_TOKEN_INVALID':
      return 'Unranked run: run verification token was unavailable when starting.';
    case 'RUN_TOO_SHORT':
      return 'Run ended too quickly to record rewards or leaderboard placement.';
    case 'UPGRADES_MISMATCH':
      return 'Garage upgrades changed while racing, so this run could not be ranked.';
    case 'ALREADY_SETTLED':
      return 'This run has already been settled.';
    case 'AUTH_REQUIRED':
    case 'AUTH_INVALID':
      return 'Session expired. Sign in again to save scores and credits.';
    default:
      return fallback && fallback.trim().length > 0
        ? fallback
        : 'Could not reach leaderboard server.';
  }
}
