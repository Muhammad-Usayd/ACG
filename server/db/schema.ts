import type { Client, InValue } from '@libsql/client';
import {
  CAR_SPECS,
  STARTER_CAR_IDS,
  VALID_CAR_IDS,
} from '../../src/game/vehicles.ts';
import {
  CloudGarageState,
  EMPTY_MODE_BEST_SCORES,
  ModeBestScores,
  getDailyPeriodKey,
  getWeeklyPeriodKey,
  isGrandmasterEligible,
  sanitizeGarageState,
  sanitizeUpgrades,
} from '../../src/game/progression.ts';

export const SCHEMA_VERSION = 4;

export interface SchemaStoredMissionEntry {
  p: number;
  c: 0 | 1;
  r: 0 | 1;
}

export type SchemaStoredMissionsMap = Record<string, SchemaStoredMissionEntry>;

export interface SchemaMigrationHelpers {
  isAllowedMissionMapKey: (key: string) => boolean;
  parseMissionsJson: (raw: string | null | undefined) => SchemaStoredMissionsMap;
  parseStoredGarage: (raw: string | null | undefined) => CloudGarageState;
  mergeUnlockedCars: (garage: CloudGarageState) => string[];
  mergeUpgradeMaps: (
    base: Record<string, ReturnType<typeof sanitizeUpgrades>>,
    extra: Record<string, ReturnType<typeof sanitizeUpgrades>>
  ) => Record<string, ReturnType<typeof sanitizeUpgrades>>;
}

async function tableExists(client: Client, name: string): Promise<boolean> {
  const res = await client.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    args: [name],
  });
  return res.rows.length > 0;
}

async function tryDropColumn(
  client: Client,
  table: string,
  cols: Set<string>,
  col: string,
  fallbackNullSql: string
): Promise<void> {
  if (!cols.has(col.toLowerCase())) return;
  try {
    await client.execute(`ALTER TABLE ${table} DROP COLUMN ${col}`);
    cols.delete(col.toLowerCase());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such column/i.test(msg)) {
      cols.delete(col.toLowerCase());
      return;
    }
    console.warn(`Could not drop column ${table}.${col} (${msg}); clearing values instead.`);
    await client.execute(fallbackNullSql);
  }
}

async function addColumnIfMissing(
  client: Client,
  cols: Set<string>,
  col: string,
  sql: string
): Promise<void> {
  if (cols.has(col.toLowerCase())) return;
  try {
    await client.execute(sql);
    cols.add(col.toLowerCase());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate column name/i.test(msg)) {
      cols.add(col.toLowerCase());
      return;
    }
    throw err;
  }
}

export async function applyConfiguredFounderId(client: Client): Promise<void> {
  const raw = process.env.FOUNDER_USER_ID?.trim();
  if (!raw || !/^\d+$/.test(raw)) return;
  const founderUserId = Number(raw);
  if (!Number.isSafeInteger(founderUserId) || founderUserId <= 0) return;

  await client.execute({
    sql: 'UPDATE users SET is_founder = 1 WHERE id = ? AND is_founder = 0',
    args: [founderUserId],
  });
}

export async function runSchemaInit(
  client: Client,
  helpers: SchemaMigrationHelpers
): Promise<void> {
  // Turso disallows write PRAGMAs (e.g. user_version), so track schema version here.
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS active_solo_runs (
      user_id INTEGER PRIMARY KEY,
      nonce TEXT NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS account_lockouts (
      account_key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      last_failed_at INTEGER NOT NULL,
      blocked_until INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verified_mp_runs (
      match_key TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      room_code TEXT NOT NULL,
      match_id TEXT NOT NULL,
      car_spec TEXT NOT NULL,
      game_mode TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      score INTEGER NOT NULL,
      distance_km REAL NOT NULL,
      sector INTEGER NOT NULL,
      peak_speed_kmh INTEGER NOT NULL,
      near_misses INTEGER NOT NULL,
      takedowns INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rate_limit_hits (
      rate_key TEXT PRIMARY KEY,
      hits INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_directory (
      code TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      status TEXT NOT NULL,
      game_mode TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      player_count INTEGER NOT NULL DEFAULT 0,
      max_players INTEGER NOT NULL DEFAULT 4,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_account_lockouts_blocked ON account_lockouts(last_failed_at, blocked_until);
    CREATE INDEX IF NOT EXISTS idx_verified_mp_runs_expires ON verified_mp_runs(expires_at);
    CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_reset ON rate_limit_hits(reset_at);
    CREATE INDEX IF NOT EXISTS idx_room_directory_expires ON room_directory(expires_at);
  `);

  let currentVersion = 0;
  const metaRes = await client.execute({
    sql: 'SELECT value FROM schema_meta WHERE key = ?',
    args: ['schema_version'],
  });
  if (metaRes.rows[0]?.value !== undefined) {
    currentVersion = Number(metaRes.rows[0].value) || 0;
  } else {
    try {
      const versionRes = await client.execute('PRAGMA user_version');
      currentVersion = Number(versionRes.rows[0]?.user_version ?? 0);
    } catch {
      currentVersion = 0;
    }
  }

  if (currentVersion >= SCHEMA_VERSION) {
    return;
  }

  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      username_lower TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      credits INTEGER NOT NULL DEFAULT 0,
      career_xp INTEGER NOT NULL DEFAULT 0,
      total_distance_km REAL NOT NULL DEFAULT 0,
      total_takedowns INTEGER NOT NULL DEFAULT 0,
      total_near_misses INTEGER NOT NULL DEFAULT 0,
      total_bosses INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0,
      best_score INTEGER NOT NULL DEFAULT 0,
      garage_json TEXT,
      missions_json TEXT,
      mode_bests_json TEXT,
      is_grandmaster INTEGER NOT NULL DEFAULT 0,
      token_version INTEGER NOT NULL DEFAULT 0,
      is_founder INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id INTEGER PRIMARY KEY,
      avatar TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      car_spec TEXT NOT NULL,
      score INTEGER NOT NULL,
      distance_km REAL NOT NULL,
      sector INTEGER NOT NULL,
      peak_speed_kmh INTEGER NOT NULL,
      near_misses INTEGER NOT NULL,
      takedowns INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'solo',
      game_mode TEXT NOT NULL DEFAULT 'classic',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS score_ghosts (
      score_id INTEGER PRIMARY KEY,
      ghost_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (score_id) REFERENCES scores(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS settled_runs (
      run_key TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      car_spec TEXT NOT NULL DEFAULT 'apex',
      mode TEXT NOT NULL DEFAULT 'solo',
      game_mode TEXT NOT NULL DEFAULT 'classic',
      score INTEGER NOT NULL DEFAULT 0,
      distance_km REAL NOT NULL DEFAULT 0,
      sector INTEGER NOT NULL DEFAULT 1,
      peak_speed_kmh INTEGER NOT NULL DEFAULT 0,
      near_misses INTEGER NOT NULL DEFAULT 0,
      takedowns INTEGER NOT NULL DEFAULT 0,
      bosses_defeated INTEGER NOT NULL DEFAULT 0,
      race_credits INTEGER NOT NULL DEFAULT 0,
      mission_credits INTEGER NOT NULL DEFAULT 0,
      xp_earned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER PRIMARY KEY,
      solo_mode TEXT NOT NULL DEFAULT 'classic',
      is_muted INTEGER NOT NULL DEFAULT 0,
      auto_accelerate INTEGER NOT NULL DEFAULT 0,
      tilt_enabled INTEGER NOT NULL DEFAULT 0,
      haptics_enabled INTEGER NOT NULL DEFAULT 1,
      ghost_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS multiplayer_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code TEXT NOT NULL,
      game_mode TEXT NOT NULL,
      track_seed INTEGER NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      standings_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS used_run_tokens (
      nonce TEXT NOT NULL,
      scope TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER NOT NULL,
      payload_hash TEXT,
      PRIMARY KEY (nonce, scope)
    );
  `);

  const usersInfo = await client.execute('PRAGMA table_info(users)');
  const userCols = new Set(usersInfo.rows.map((r) => String(r.name).toLowerCase()));
  const userMigrations: [string, string][] = [
    ['credits', 'ALTER TABLE users ADD COLUMN credits INTEGER NOT NULL DEFAULT 0'],
    ['career_xp', 'ALTER TABLE users ADD COLUMN career_xp INTEGER NOT NULL DEFAULT 0'],
    ['total_distance_km', 'ALTER TABLE users ADD COLUMN total_distance_km REAL NOT NULL DEFAULT 0'],
    ['total_takedowns', 'ALTER TABLE users ADD COLUMN total_takedowns INTEGER NOT NULL DEFAULT 0'],
    ['total_near_misses', 'ALTER TABLE users ADD COLUMN total_near_misses INTEGER NOT NULL DEFAULT 0'],
    ['total_bosses', 'ALTER TABLE users ADD COLUMN total_bosses INTEGER NOT NULL DEFAULT 0'],
    ['total_runs', 'ALTER TABLE users ADD COLUMN total_runs INTEGER NOT NULL DEFAULT 0'],
    ['best_score', 'ALTER TABLE users ADD COLUMN best_score INTEGER NOT NULL DEFAULT 0'],
    ['garage_json', 'ALTER TABLE users ADD COLUMN garage_json TEXT'],
    ['missions_json', 'ALTER TABLE users ADD COLUMN missions_json TEXT'],
    ['mode_bests_json', 'ALTER TABLE users ADD COLUMN mode_bests_json TEXT'],
    ['is_grandmaster', 'ALTER TABLE users ADD COLUMN is_grandmaster INTEGER NOT NULL DEFAULT 0'],
    ['token_version', 'ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0'],
    ['is_founder', 'ALTER TABLE users ADD COLUMN is_founder INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, sql] of userMigrations) {
    await addColumnIfMissing(client, userCols, col, sql);
  }

  const scoresInfo = await client.execute('PRAGMA table_info(scores)');
  const scoreCols = new Set(scoresInfo.rows.map((r) => String(r.name).toLowerCase()));
  await addColumnIfMissing(
    client,
    scoreCols,
    'game_mode',
    "ALTER TABLE scores ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'"
  );

  const settledInfo = await client.execute('PRAGMA table_info(settled_runs)');
  const settledCols = new Set(settledInfo.rows.map((r) => String(r.name).toLowerCase()));
  const settledMigrations: [string, string][] = [
    ['car_spec', "ALTER TABLE settled_runs ADD COLUMN car_spec TEXT NOT NULL DEFAULT 'apex'"],
    ['mode', "ALTER TABLE settled_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'solo'"],
    ['game_mode', "ALTER TABLE settled_runs ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'"],
    ['score', 'ALTER TABLE settled_runs ADD COLUMN score INTEGER NOT NULL DEFAULT 0'],
    ['distance_km', 'ALTER TABLE settled_runs ADD COLUMN distance_km REAL NOT NULL DEFAULT 0'],
    ['sector', 'ALTER TABLE settled_runs ADD COLUMN sector INTEGER NOT NULL DEFAULT 1'],
    ['peak_speed_kmh', 'ALTER TABLE settled_runs ADD COLUMN peak_speed_kmh INTEGER NOT NULL DEFAULT 0'],
    ['near_misses', 'ALTER TABLE settled_runs ADD COLUMN near_misses INTEGER NOT NULL DEFAULT 0'],
    ['takedowns', 'ALTER TABLE settled_runs ADD COLUMN takedowns INTEGER NOT NULL DEFAULT 0'],
    ['bosses_defeated', 'ALTER TABLE settled_runs ADD COLUMN bosses_defeated INTEGER NOT NULL DEFAULT 0'],
    ['race_credits', 'ALTER TABLE settled_runs ADD COLUMN race_credits INTEGER NOT NULL DEFAULT 0'],
    ['mission_credits', 'ALTER TABLE settled_runs ADD COLUMN mission_credits INTEGER NOT NULL DEFAULT 0'],
    ['xp_earned', 'ALTER TABLE settled_runs ADD COLUMN xp_earned INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, sql] of settledMigrations) {
    await addColumnIfMissing(client, settledCols, col, sql);
  }

  const usedTokensInfo = await client.execute('PRAGMA table_info(used_run_tokens)');
  const usedTokenCols = new Set(usedTokensInfo.rows.map((r) => String(r.name).toLowerCase()));
  await addColumnIfMissing(
    client,
    usedTokenCols,
    'payload_hash',
    'ALTER TABLE used_run_tokens ADD COLUMN payload_hash TEXT'
  );

  // Deduplicate legacy scores before ensuring unique index
  const idxCheck = await client.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_scores_user_mode_car_unique' LIMIT 1",
    args: [],
  });
  if (idxCheck.rows.length === 0) {
    await client.execute('DROP INDEX IF EXISTS idx_scores_user_mode_unique');
    await client.execute(`
      DELETE FROM scores
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, mode, game_mode, car_spec
                   ORDER BY score DESC, id DESC
                 ) AS rn
          FROM scores
        )
        WHERE rn = 1
      )
    `);
    await client.execute(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_scores_user_mode_car_unique ON scores(user_id, mode, game_mode, car_spec)'
    );
  }

  await client.executeMultiple(`
    CREATE INDEX IF NOT EXISTS idx_scores_score ON scores(score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_mode_score ON scores(mode, game_mode, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_mode_car_score ON scores(mode, game_mode, car_spec, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scores_car_score ON scores(car_spec, score DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_multiplayer_matches_created_at ON multiplayer_matches(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_settled_runs_user_created ON settled_runs(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_settled_runs_created_at ON settled_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_used_run_tokens_expires_at ON used_run_tokens(expires_at);
  `);

  const nowMs = Date.now();

  if (currentVersion < 2) {
    if (userCols.has('avatar')) {
      await client.execute({
        sql: `INSERT OR IGNORE INTO user_avatars (user_id, avatar, updated_at)
              SELECT id, avatar, ? FROM users WHERE avatar IS NOT NULL AND avatar != ''`,
        args: [nowMs],
      });
      await tryDropColumn(
        client,
        'users',
        userCols,
        'avatar',
        'UPDATE users SET avatar = NULL WHERE avatar IS NOT NULL'
      );
    }

    if (scoreCols.has('ghost_json')) {
      await client.execute(`
        INSERT OR IGNORE INTO score_ghosts (score_id, ghost_json, updated_at)
        SELECT id, ghost_json, created_at FROM scores WHERE ghost_json IS NOT NULL AND ghost_json != ''
      `);
      await tryDropColumn(
        client,
        'scores',
        scoreCols,
        'ghost_json',
        'UPDATE scores SET ghost_json = NULL WHERE ghost_json IS NOT NULL'
      );
    }

    if (await tableExists(client, 'user_missions')) {
      const nowDate = new Date(nowMs);
      const dailyKey = getDailyPeriodKey(nowDate);
      const weeklyKey = getWeeklyPeriodKey(nowDate);
      const mRes = await client.execute({
        sql: `SELECT user_id, mission_id, period_key, progress, completed, reward_claimed
              FROM user_missions WHERE period_key IN (?, ?)`,
        args: [dailyKey, weeklyKey],
      });
      if (mRes.rows.length > 0) {
        const grouped = new Map<number, SchemaStoredMissionsMap>();
        for (const r of mRes.rows) {
          const uid = Number(r.user_id);
          const key = `${String(r.mission_id)}:${String(r.period_key)}`;
          if (!helpers.isAllowedMissionMapKey(key)) continue;
          const map = grouped.get(uid) ?? (Object.create(null) as SchemaStoredMissionsMap);
          map[key] = {
            p: Math.max(0, Number(r.progress ?? 0)),
            c: Number(r.completed ?? 0) === 1 ? 1 : 0,
            r: Number(r.reward_claimed ?? 0) === 1 ? 1 : 0,
          };
          grouped.set(uid, map);
        }
        for (const [uid, legacyMap] of grouped.entries()) {
          const uRes = await client.execute({
            sql: 'SELECT missions_json FROM users WHERE id = ?',
            args: [uid],
          });
          const uRow = uRes.rows[0];
          if (!uRow) continue;
          const currentMap = helpers.parseMissionsJson(
            uRow.missions_json !== null && uRow.missions_json !== undefined
              ? String(uRow.missions_json)
              : null
          );
          let changed = false;
          for (const [k, legacyEntry] of Object.entries(legacyMap)) {
            const prev = currentMap[k];
            if (!prev) {
              currentMap[k] = legacyEntry;
              changed = true;
            } else {
              const merged: SchemaStoredMissionEntry = {
                p: Math.max(prev.p, legacyEntry.p),
                c: prev.c || legacyEntry.c ? 1 : 0,
                r: prev.r || legacyEntry.r ? 1 : 0,
              };
              if (merged.p !== prev.p || merged.c !== prev.c || merged.r !== prev.r) {
                currentMap[k] = merged;
                changed = true;
              }
            }
          }
          if (changed) {
            await client.execute({
              sql: 'UPDATE users SET missions_json = ? WHERE id = ?',
              args: [JSON.stringify(currentMap), uid],
            });
          }
        }
      }
      await client.execute('DROP TABLE IF EXISTS user_missions');
    }

    const hasUnlockedTable = await tableExists(client, 'unlocked_cars');
    const hasUpgradesTable = await tableExists(client, 'car_upgrades');
    if (hasUnlockedTable || hasUpgradesTable) {
      const legacyUnlockedByUser = new Map<number, string[]>();
      const legacyUpgradesByUser = new Map<
        number,
        Record<string, ReturnType<typeof sanitizeUpgrades>>
      >();
      const touchedUsers = new Set<number>();

      if (hasUnlockedTable) {
        const uRes = await client.execute('SELECT user_id, car_spec FROM unlocked_cars');
        for (const r of uRes.rows) {
          const uid = Number(r.user_id);
          const carId = String(r.car_spec ?? '');
          if (!VALID_CAR_IDS.has(carId)) continue;
          touchedUsers.add(uid);
          const list = legacyUnlockedByUser.get(uid);
          if (list) list.push(carId);
          else legacyUnlockedByUser.set(uid, [carId]);
        }
      }

      if (hasUpgradesTable) {
        const upRes = await client.execute(
          'SELECT user_id, car_spec, engine, nitro, tires, armor FROM car_upgrades'
        );
        for (const r of upRes.rows) {
          const uid = Number(r.user_id);
          const carId = String(r.car_spec ?? '');
          if (!VALID_CAR_IDS.has(carId)) continue;
          touchedUsers.add(uid);
          const map = legacyUpgradesByUser.get(uid) ?? Object.create(null);
          map[carId] = sanitizeUpgrades({
            engine: Number(r.engine ?? 0),
            nitro: Number(r.nitro ?? 0),
            tires: Number(r.tires ?? 0),
            armor: Number(r.armor ?? 0),
          });
          legacyUpgradesByUser.set(uid, map);
        }
      }

      for (const uid of touchedUsers) {
        const userRes = await client.execute({
          sql: 'SELECT garage_json FROM users WHERE id = ?',
          args: [uid],
        });
        const userRow = userRes.rows[0];
        if (!userRow) continue;
        const rawJson =
          userRow.garage_json !== null && userRow.garage_json !== undefined
            ? String(userRow.garage_json)
            : null;
        const existing = helpers.parseStoredGarage(rawJson);
        const mergedUpgrades = helpers.mergeUpgradeMaps(
          existing.upgrades,
          legacyUpgradesByUser.get(uid) ?? {}
        );
        const mergedUnlocked = Array.from(
          new Set<string>([
            ...STARTER_CAR_IDS,
            ...existing.unlockedCars,
            ...(legacyUnlockedByUser.get(uid) ?? []),
          ])
        ).filter((id) => VALID_CAR_IDS.has(id));
        const nextGarage = sanitizeGarageState({
          ...existing,
          upgrades: mergedUpgrades,
          unlockedCars: mergedUnlocked,
        });
        await client.execute({
          sql: 'UPDATE users SET garage_json = ? WHERE id = ?',
          args: [JSON.stringify(nextGarage), uid],
        });
      }

      if (hasUnlockedTable) await client.execute('DROP TABLE IF EXISTS unlocked_cars');
      if (hasUpgradesTable) await client.execute('DROP TABLE IF EXISTS car_upgrades');
    }

    const [allUsersRes, bestsRes] = await client.batch(
      [
        'SELECT id, garage_json FROM users',
        `SELECT user_id, game_mode, MAX(score) AS best
         FROM scores WHERE mode = 'solo' GROUP BY user_id, game_mode`,
      ],
      'read'
    );
    const bestsByUser = new Map<number, ModeBestScores>();
    for (const r of bestsRes.rows) {
      const uid = Number(r.user_id);
      const gm = String(r.game_mode ?? '');
      const sc = Math.max(0, Math.floor(Number(r.best ?? 0)));
      const entry = bestsByUser.get(uid) ?? { ...EMPTY_MODE_BEST_SCORES };
      if (gm === 'classic' || gm === 'blitz' || gm === 'endless' || gm === 'hardcore') {
        entry[gm] = Math.max(entry[gm], sc);
      }
      bestsByUser.set(uid, entry);
    }

    const backfillWrites: { sql: string; args: InValue[] }[] = [];
    for (const r of allUsersRes.rows) {
      const uid = Number(r.id);
      const garage = helpers.parseStoredGarage(
        r.garage_json !== null && r.garage_json !== undefined ? String(r.garage_json) : null
      );
      const unlocked = helpers.mergeUnlockedCars(garage);
      const modeBests = bestsByUser.get(uid) ?? { ...EMPTY_MODE_BEST_SCORES };
      const isGm = isGrandmasterEligible({
        unlockedCount: unlocked.length,
        totalCars: CAR_SPECS.length,
        modeBestScores: modeBests,
      });
      backfillWrites.push({
        sql: 'UPDATE users SET mode_bests_json = ?, is_grandmaster = ? WHERE id = ?',
        args: [JSON.stringify(modeBests), isGm ? 1 : 0, uid],
      });
    }
    if (backfillWrites.length > 0) {
      await client.batch(backfillWrites, 'write');
    }
  }

  // Existing DB-backed is_founder flags (e.g. legacy Founder row) are preserved untouched.
  await client.execute({
    sql: `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [String(SCHEMA_VERSION)],
  });
}
