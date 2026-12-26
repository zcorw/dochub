import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type DocHubDb = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  pool: pg.Pool;
  db: DocHubDb;
  close: () => Promise<void>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function createDatabase(databaseUrl: string): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    close: async () => {
      await pool.end();
    },
  };
}

/**
 * Executes a callback inside a PostgreSQL transaction scoped to a single owner user
 * under a non-superuser RLS role so cross-tenant reads and writes are rejected by Postgres itself.
 */
export async function withUserContext<T>(
  pool: pg.Pool,
  userId: string,
  fn: (db: DocHubDb) => Promise<T>,
  rlsRole = 'dochub_rls_user',
): Promise<T> {
  if (!UUID_REGEX.test(userId)) {
    throw new Error('withUserContext requires a valid UUID userId');
  }
  if (!IDENT_REGEX.test(rlsRole)) {
    throw new Error('withUserContext requires a valid SQL role identifier');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${rlsRole}`);
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);

    const txDb = drizzle(client, { schema });
    const result = await fn(txDb);

    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function checkPostgresHealth(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
