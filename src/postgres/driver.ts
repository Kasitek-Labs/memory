import pg from "pg";
import type { Pool, PoolClient } from "pg";
import type { SqlDriver, SqlSession, SqlValue } from "../adapters/sql-driver.js";

const { Pool: PgPool } = pg;

function toPgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function isRetryablePgError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === "40001" || code === "40P01" || code === "55P03";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PostgresSqlDriverOptions {
  readonly schema: string;
  readonly retryAttempts?: number;
  readonly retryDelayMs?: number;
  /** Additional schemas (for example public for extensions) included in search_path. */
  readonly extraSchemas?: readonly string[];
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export class PostgresSqlDriver implements SqlDriver {
  readonly cleanupLockClause = " FOR UPDATE SKIP LOCKED";
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly schema: string;
  private readonly extraSchemas: string[];
  private readonly retryAttempts: number;
  private readonly retryDelayMs: number;

  constructor(pool: Pool, ownsPool: boolean, options: PostgresSqlDriverOptions) {
    this.pool = pool;
    this.ownsPool = ownsPool;
    this.schema = options.schema;
    this.extraSchemas = [];
    for (const extra of options.extraSchemas ?? []) this.addExtraSchema(extra);
    this.retryAttempts = options.retryAttempts ?? 4;
    this.retryDelayMs = options.retryDelayMs ?? 10;
  }

  addExtraSchema(schema: string): void {
    if (!IDENTIFIER.test(schema)) {
      throw new Error(`Invalid PostgreSQL search_path schema: ${schema}`);
    }
    if (schema !== this.schema && !this.extraSchemas.includes(schema)) {
      this.extraSchemas.push(schema);
    }
  }

  private searchPathSql(): string {
    const schemas = [this.schema, ...this.extraSchemas].map((name) => `"${name}"`);
    return `SET LOCAL search_path TO ${schemas.join(", ")}`;
  }

  private session(client: PoolClient): SqlSession {
    return {
      async queryRows<Row extends Record<string, unknown>>(
        sql: string,
        params: readonly SqlValue[] = [],
      ) {
        const result = await client.query(toPgSql(sql), [...params]);
        return result.rows as Row[];
      },
      async execute(sql: string, params: readonly SqlValue[] = []) {
        const result = await client.query(toPgSql(sql), [...params]);
        return { changes: result.rowCount ?? 0 };
      },
      async lock(key: string, namespace: number) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`${namespace}:${key}`],
        );
      },
    };
  }

  async transaction<T>(fn: (session: SqlSession) => Promise<T>): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(this.searchPathSql());
        const result = await fn(this.session(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error.
        }
        if (isRetryablePgError(error) && attempt < this.retryAttempts) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
  }

  async syncErasureSequence(session: SqlSession): Promise<void> {
    await session.queryRows(
      `SELECT setval(
         pg_get_serial_sequence('${this.schema}.erasures', 'event_id'),
         GREATEST(COALESCE((SELECT MAX(event_id) FROM erasures), 0), 1),
         COALESCE((SELECT MAX(event_id) FROM erasures), 0) > 0
       )`,
    );
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }
}

export function createPostgresPool(
  connectionString: string,
  options: { max?: number; connectionTimeoutMillis?: number } = {},
): Pool {
  return new PgPool({
    connectionString,
    ...(options.max !== undefined ? { max: options.max } : { max: 4 }),
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
}
