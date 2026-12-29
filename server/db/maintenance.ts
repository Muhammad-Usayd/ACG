import { logError, logInfo, logWarn } from '../logger.ts';
import { getDbClient, getDbMode } from './client.ts';

export const PRUNE_BATCH_LIMIT = 250;
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const VACUUM_INTERVAL_MS = 24 * 60 * 60 * 1000;

let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
let maintenanceRunning = false;
let lastVacuumAt = 0;

export async function pruneExpiredSessions(now = Date.now()): Promise<void> {
  await getDbClient().execute({
    sql: `DELETE FROM sessions
          WHERE id_hash IN (
            SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT ?
          )`,
    args: [now, PRUNE_BATCH_LIMIT],
  });
}

export async function pruneOldRecords(now = Date.now()): Promise<void> {
  const cutoff = now - RETENTION_MS;
  const lockoutCutoff = now - 15 * 60_000;
  await getDbClient().batch(
    [
      {
        sql: `DELETE FROM settled_runs
              WHERE run_key IN (
                SELECT run_key FROM settled_runs WHERE created_at < ? LIMIT ?
              )`,
        args: [cutoff, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM multiplayer_matches
              WHERE id IN (
                SELECT id FROM multiplayer_matches WHERE created_at < ? LIMIT ?
              )`,
        args: [cutoff, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM used_run_tokens
              WHERE rowid IN (
                SELECT rowid FROM used_run_tokens WHERE expires_at < ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM active_solo_runs
              WHERE user_id IN (
                SELECT user_id FROM active_solo_runs WHERE expires_at <= ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM account_lockouts
              WHERE account_key IN (
                SELECT account_key FROM account_lockouts
                WHERE last_failed_at <= ? AND blocked_until <= ?
                LIMIT ?
              )`,
        args: [lockoutCutoff, now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM verified_mp_runs
              WHERE match_key IN (
                SELECT match_key FROM verified_mp_runs WHERE expires_at <= ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM rate_limit_hits
              WHERE rate_key IN (
                SELECT rate_key FROM rate_limit_hits WHERE reset_at <= ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
      {
        sql: `DELETE FROM room_directory
              WHERE code IN (
                SELECT code FROM room_directory WHERE expires_at <= ? LIMIT ?
              )`,
        args: [now, PRUNE_BATCH_LIMIT],
      },
    ],
    'write'
  );
}

export async function optimizeLocalSqlite(options?: {
  runVacuum?: boolean;
}): Promise<{ ran: boolean; vacuumed: boolean }> {
  if (getDbMode() !== 'local') {
    return { ran: false, vacuumed: false };
  }

  const client = getDbClient();
  let vacuumed = false;
  try {
    await client.execute('PRAGMA optimize');
    await client.execute('ANALYZE');
    if (options?.runVacuum) {
      await client.execute('VACUUM');
      lastVacuumAt = Date.now();
      vacuumed = true;
    }
    logInfo('sqlite_maintenance_complete', { vacuumed });
    return { ran: true, vacuumed };
  } catch (err) {
    logWarn('sqlite_maintenance_failed', { err });
    return { ran: false, vacuumed: false };
  }
}

export function startMaintenancePruning(): void {
  if (maintenanceTimer) return;
  lastVacuumAt = Date.now();
  maintenanceTimer = setInterval(() => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    const now = Date.now();
    const shouldVacuum = now - lastVacuumAt >= VACUUM_INTERVAL_MS;

    void Promise.all([pruneExpiredSessions(now), pruneOldRecords(now)])
      .then(async () => {
        if (getDbMode() === 'local') {
          await optimizeLocalSqlite({ runVacuum: shouldVacuum });
        }
      })
      .catch((err) => {
        logError('db_maintenance_pruning_failed', { err });
      })
      .finally(() => {
        maintenanceRunning = false;
      });
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();
}

export function stopMaintenancePruning(): void {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
}
