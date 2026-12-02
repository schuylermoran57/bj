import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { ensureAdmin } from '../../../src/auth/admin-user.ts';
import { createPool, migrate } from '../../../src/db/pool.ts';
import { PVP_SQL } from '../../../src/db/pvp-schema.ts';
import { ADMIN_SQL, LEADERBOARD_SQL } from '../../../src/db/schema.ts';

export interface E2eDatabase {
  container: StartedPostgreSqlContainer;
  superUrl: string;
  leaderboardUrl: string;
  adminUrl: string;
  pvpUrl: string;
  leaderboardPool: pg.Pool;
  adminPool: pg.Pool;
  pvpPool: pg.Pool;
  stop: () => Promise<void>;
}

function buildDbUrl(
  baseUri: string,
  database: string,
  creds?: { username: string; password: string },
): string {
  const url = new URL(baseUri);
  url.pathname = `/${database}`;
  if (creds) {
    url.username = creds.username;
    url.password = creds.password;
  }
  return url.toString();
}

export async function startE2eDatabase(): Promise<E2eDatabase> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('postgres')
    .withUsername('postgres')
    .withPassword('postgres')
    .start();

  const superUrl = container.getConnectionUri();
  const rootClient = new pg.Client({ connectionString: superUrl });
  await rootClient.connect();
  try {
    // Replicate docker/initdb/01-databases.sh role & isolation semantics exactly.
    await rootClient.query("CREATE ROLE leaderboard_user LOGIN PASSWORD 'leaderboard_pass'");
    await rootClient.query("CREATE ROLE admin_user LOGIN PASSWORD 'admin_pass'");
    await rootClient.query("CREATE ROLE pvp_user LOGIN PASSWORD 'pvp_pass'");
    await rootClient.query('CREATE DATABASE freebj_leaderboard OWNER leaderboard_user');
    await rootClient.query('CREATE DATABASE freebj_admin OWNER admin_user');
    await rootClient.query('CREATE DATABASE freebj_pvp OWNER pvp_user');
    await rootClient.query('REVOKE ALL ON DATABASE freebj_leaderboard FROM PUBLIC');
    await rootClient.query('REVOKE ALL ON DATABASE freebj_admin FROM PUBLIC');
    await rootClient.query('REVOKE ALL ON DATABASE freebj_pvp FROM PUBLIC');
    await rootClient.query('GRANT CONNECT ON DATABASE freebj_leaderboard TO leaderboard_user');
    await rootClient.query('GRANT CONNECT ON DATABASE freebj_admin TO admin_user');
    await rootClient.query('GRANT CONNECT ON DATABASE freebj_pvp TO pvp_user');
  } finally {
    await rootClient.end();
  }

  for (const [dbName, owner] of [
    ['freebj_leaderboard', 'leaderboard_user'],
    ['freebj_admin', 'admin_user'],
    ['freebj_pvp', 'pvp_user'],
  ] as const) {
    const dbClient = new pg.Client({ connectionString: buildDbUrl(superUrl, dbName) });
    await dbClient.connect();
    try {
      await dbClient.query(`ALTER SCHEMA public OWNER TO ${owner}`);
      await dbClient.query(`GRANT ALL ON SCHEMA public TO ${owner}`);
    } finally {
      await dbClient.end();
    }
  }

  const leaderboardUrl = buildDbUrl(superUrl, 'freebj_leaderboard', {
    username: 'leaderboard_user',
    password: 'leaderboard_pass',
  });
  const adminUrl = buildDbUrl(superUrl, 'freebj_admin', {
    username: 'admin_user',
    password: 'admin_pass',
  });
  const pvpUrl = buildDbUrl(superUrl, 'freebj_pvp', {
    username: 'pvp_user',
    password: 'pvp_pass',
  });

  const leaderboardPool = createPool(leaderboardUrl);
  const adminPool = createPool(adminUrl);
  const pvpPool = createPool(pvpUrl);

  await migrate(leaderboardPool, LEADERBOARD_SQL);
  await migrate(adminPool, ADMIN_SQL);
  await migrate(pvpPool, PVP_SQL);
  await ensureAdmin(adminPool, 'admin', 'test-password');

  const stop = async () => {
    await Promise.all([
      leaderboardPool.end().catch(() => undefined),
      adminPool.end().catch(() => undefined),
      pvpPool.end().catch(() => undefined),
    ]);
    await container.stop();
  };

  return {
    container,
    superUrl,
    leaderboardUrl,
    adminUrl,
    pvpUrl,
    leaderboardPool,
    adminPool,
    pvpPool,
    stop,
  };
}

export async function truncatePvpTables(pvpPool: pg.Pool): Promise<void> {
  await pvpPool.query(
    'TRUNCATE TABLE chain_cursors, chain_logs, tickets, matches, reveals, actions, claims, pvp_sessions RESTART IDENTITY CASCADE',
  );
}

export async function truncateLeaderboardAndAdmin(
  leaderboardPool: pg.Pool,
  adminPool: pg.Pool,
): Promise<void> {
  await leaderboardPool.query('TRUNCATE TABLE hands, sessions RESTART IDENTITY CASCADE');
  await adminPool.query('TRUNCATE TABLE admin_sessions, audit_log RESTART IDENTITY CASCADE');
}
