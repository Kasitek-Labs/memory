export type SqlValue = string | number | null;

export interface SqlSession {
  queryRows<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<Row[]>;
  execute(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<{ readonly changes: number }>;
  /** Serialize writers for one logical key. SQLite relies on BEGIN IMMEDIATE; PostgreSQL uses advisory xact locks. */
  lock(key: string, namespace: number): Promise<void>;
}

export interface SqlDriver {
  /** SQL fragment appended to cleanup claim queries, e.g. FOR UPDATE SKIP LOCKED on PostgreSQL. */
  readonly cleanupLockClause: string;
  transaction<T>(fn: (session: SqlSession) => Promise<T>): Promise<T>;
  syncErasureSequence?(session: SqlSession): Promise<void>;
  close(): Promise<void>;
}
