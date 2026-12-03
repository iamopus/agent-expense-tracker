import pg from 'pg';
import { log } from '../log.ts';

/** The small part of a database driver the app needs. Tests run it on PGlite. */
export interface Db {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs several statements at once, without parameters. */
  exec(sql: string): Promise<void>;
  transaction<T>(run: (tx: Db) => Promise<T>): Promise<T>;
}

export function createPgDb(connectionString: string): Db & { close(): Promise<void> } {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    // Without limits one stuck query would stop the bot for everyone.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  pool.on('error', (err) => log.error('postgres_pool_error', { err }));

  const wrap = (runner: pg.Pool | pg.PoolClient): Pick<Db, 'query' | 'exec'> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      return (await runner.query(sql, params)).rows as T[];
    },
    async exec(sql) {
      await runner.query(sql);
    },
  });

  return {
    ...wrap(pool),
    async transaction(run) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const tx: Db = { ...wrap(client), transaction: (inner) => inner(tx) };
        const result = await run(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        // If even ROLLBACK fails, the connection must not return to the pool.
        await client.query('ROLLBACK').catch((e: Error) => (broken = e));
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
