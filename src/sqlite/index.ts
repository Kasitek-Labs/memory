import { chmodSync, existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqlDriver, SqlSession, SqlValue } from "../adapters/sql-driver.js";
import { SqlMemoryStore, type SqlMemoryStoreOptions } from "../adapters/sql-store.js";
import {
  runSqliteMigrations,
  SQLITE_MIGRATIONS,
  type SqliteMigration,
} from "./migrations.js";

export interface SqliteMemoryStoreOptions extends Omit<SqlMemoryStoreOptions, "digestKey"> {
  readonly databasePath: string;
  readonly digestKey?: string | Uint8Array;
  readonly busyTimeoutMs?: number;
  readonly retryAttempts?: number;
  readonly retryDelayMs?: number;
  readonly autoMigrate?: boolean;
  readonly migrations?: readonly SqliteMigration[];
}

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("database is locked") ||
    message.includes("sqlite_busy") ||
    message.includes("database table is locked")
  );
}

const processFileLocks = new Map<string, Promise<void>>();

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

class SqliteSqlDriver implements SqlDriver {
  readonly cleanupLockClause = "";
  private readonly db: DatabaseSync;
  private readonly retryAttempts: number;
  private readonly retryDelayMs: number;
  private readonly lockKey?: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    db: DatabaseSync,
    options: { retryAttempts: number; retryDelayMs: number; databasePath: string },
  ) {
    this.db = db;
    this.retryAttempts = options.retryAttempts;
    this.retryDelayMs = options.retryDelayMs;
    this.lockKey =
      options.databasePath === ":memory:" ? undefined : resolvePath(options.databasePath);
  }

  private session(): SqlSession {
    const db = this.db;
    const run = (sql: string, params: readonly SqlValue[], mode: "all" | "run") => {
      const statement = db.prepare(sql);
      try {
        if (mode === "all") return statement.all(...params) as Record<string, unknown>[];
        const result = statement.run(...params);
        return { changes: Number(result.changes) };
      } finally {
        // StatementSync is finalized by GC / when db closes; no explicit finalize required.
      }
    };
    return {
      async queryRows<Row extends Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) {
        return run(sql, params, "all") as Row[];
      },
      async execute(sql: string, params: readonly SqlValue[] = []) {
        return run(sql, params, "run") as { changes: number };
      },
      async lock() {
        // BEGIN IMMEDIATE serializes writers; no per-key lock needed.
      },
    };
  }

  async transaction<T>(fn: (session: SqlSession) => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    let releaseFile: (() => void) | undefined;
    if (this.lockKey) {
      const key = this.lockKey;
      const previousFile = processFileLocks.get(key) ?? Promise.resolve();
      let releaseCurrent!: () => void;
      const current = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });
      processFileLocks.set(key, current);
      await previousFile;
      releaseFile = () => {
        releaseCurrent();
        if (processFileLocks.get(key) === current) processFileLocks.delete(key);
      };
    }
    try {
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          this.db.exec("BEGIN IMMEDIATE");
          const result = await fn(this.session());
          this.db.exec("COMMIT");
          return result;
        } catch (error) {
          try {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors, preserve root error.
          }
          if (isBusyError(error) && attempt <= this.retryAttempts) {
            sleepSync(this.retryDelayMs * attempt);
            continue;
          }
          throw error;
        }
      }
    } finally {
      releaseFile?.();
      release();
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

export class SqliteMemoryStore extends SqlMemoryStore {
  readonly databasePath: string;
  private readonly db: DatabaseSync;
  private readonly migrations: readonly SqliteMigration[];

  constructor(options: SqliteMemoryStoreOptions) {
    if (typeof options.databasePath !== "string" || options.databasePath.trim().length === 0) {
      throw new Error("SQLite memory store requires a databasePath");
    }
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error("busyTimeoutMs must be a non-negative number");
    }
    const retryAttempts = options.retryAttempts ?? 5;
    const retryDelayMs = options.retryDelayMs ?? 10;
    const existed = options.databasePath !== ":memory:" && existsSync(options.databasePath);
    const db = new DatabaseSync(options.databasePath, {
      timeout: busyTimeoutMs,
      enableForeignKeyConstraints: true,
    });
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)};`);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    if (options.databasePath !== ":memory:" && !existed) {
      try {
        chmodSync(options.databasePath, 0o600);
      } catch {
        // Best-effort file permission hardening on platforms that support chmod.
      }
    }
    const migrations = options.migrations ?? SQLITE_MIGRATIONS;
    if (options.autoMigrate !== false) resolveSqliteMigrations(db, migrations);
    const driver = new SqliteSqlDriver(db, {
      retryAttempts,
      retryDelayMs,
      databasePath: options.databasePath,
    });
    super(driver, {
      ...(options.storeId !== undefined ? { storeId: options.storeId } : {}),
      ...(options.digestKey !== undefined ? { digestKey: options.digestKey } : {}),
      ...(options.cleanup !== undefined ? { cleanup: options.cleanup } : {}),
      ...(options.deduplicationWindowMs !== undefined
        ? { deduplicationWindowMs: options.deduplicationWindowMs }
        : {}),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    });
    this.databasePath = options.databasePath;
    this.db = db;
    this.migrations = migrations;
  }

  async migrate(): Promise<{ readonly applied: readonly string[] }> {
    return { applied: resolveSqliteMigrations(this.db, this.migrations) };
  }
}

function resolveSqliteMigrations(
  db: DatabaseSync,
  migrations: readonly SqliteMigration[],
): string[] {
  return runSqliteMigrations(db, migrations);
}

export function createSqliteMemoryStore(
  options: SqliteMemoryStoreOptions,
): SqliteMemoryStore {
  return new SqliteMemoryStore(options);
}

export { runSqliteMigrations, SQLITE_MIGRATIONS, type SqliteMigration } from "./migrations.js";
