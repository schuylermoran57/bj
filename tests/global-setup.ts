import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { PostgreSqlContainer } from '@testcontainers/postgresql';

let stop: (() => Promise<unknown>) | undefined;

export async function setup(): Promise<void> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('freebj_leaderboard')
    .withUsername('freebj')
    .withPassword('freebj')
    .start();
  stop = () => container.stop();

  const leaderboardUrl = container.getConnectionUri();
  const client = new pg.Client({ connectionString: leaderboardUrl });
  await client.connect();
  await client.query('CREATE DATABASE freebj_admin');
  await client.query("CREATE ROLE pvp_user LOGIN PASSWORD 'pvp_pass'");
  await client.query('CREATE DATABASE freebj_pvp OWNER pvp_user');
  await client.query('REVOKE ALL ON DATABASE freebj_pvp FROM PUBLIC');
  await client.query('GRANT CONNECT ON DATABASE freebj_pvp TO pvp_user');
  await client.end();

  const pvpAdminClient = new pg.Client({ connectionString: databaseUrl(leaderboardUrl, 'freebj_pvp') });
  await pvpAdminClient.connect();
  await pvpAdminClient.query('ALTER SCHEMA public OWNER TO pvp_user');
  await pvpAdminClient.query('GRANT ALL ON SCHEMA public TO pvp_user');
  await pvpAdminClient.end();

  const adminUrl = databaseUrl(leaderboardUrl, 'freebj_admin');
  const pvpUrl = databaseUrl(leaderboardUrl, 'freebj_pvp', {
    username: 'pvp_user',
    password: 'pvp_pass',
  });
  await writeFile('/tmp/freebj-test-env.json', JSON.stringify({ leaderboardUrl, adminUrl, pvpUrl }));
}

export async function teardown(): Promise<void> {
  await stop?.();
}

function databaseUrl(
  base: string,
  database: string,
  credentials?: { username: string; password: string },
): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  if (credentials) {
    url.username = credentials.username;
    url.password = credentials.password;
  }
  return url.toString();
}
