import type { Pool } from "pg";
import { MemoryStoreUnavailableError, MemoryValidationError } from "../contracts/errors.js";
import { SqlMemoryStore, type SqlMemoryStoreOptions } from "../adapters/sql-store.js";
import { createPostgresPool, PostgresSqlDriver } from "./driver.js";
import {
  POSTGRES_MIGRATIONS,
  runPostgresMigrations,
  validateSchemaName,
  type PostgresMigration,
  type PostgresMigrationOptions,
} from "./migrations.js";

export interface PostgresMemoryStoreOptions
  extends Omit<SqlMemoryStoreOptions, "digestKey"> {
  readonly connectionString?: string;
  readonly pool?: Pool;
  readonly schema?: string;
  readonly digestKey?: string | Uint8Array;
  readonly autoMigrate?: boolean;
  readonly migrations?: readonly PostgresMigration[];
  readonly maxPoolSize?: number;
  readonly connectionTimeoutMillis?: number;
  readonly retryAttempts?: number;
  readonly retryDelayMs?: number;
}

export class PostgresMemoryStore extends SqlMemoryStore {
  readonly schema: string;
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly autoMigrate: boolean;
  private readonly migrations: readonly PostgresMigration[];
  private migrationPromise?: Promise<void>;

  constructor(options: PostgresMemoryStoreOptions) {
    const schema = validateSchemaName(options.schema ?? "memory");
    let pool: Pool;
    let ownsPool = false;
    if (options.pool) {
      pool = options.pool;
    } else if (typeof options.connectionString === "string" && options.connectionString.length > 0) {
      pool = createPostgresPool(options.connectionString, {
        ...(options.maxPoolSize !== undefined ? { max: options.maxPoolSize } : {}),
        ...(options.connectionTimeoutMillis !== undefined
          ? { connectionTimeoutMillis: options.connectionTimeoutMillis }
          : {}),
      });
      ownsPool = true;
    } else {
      throw new MemoryStoreUnavailableError(
        "A PostgreSQL pool or connectionString is required",
        false,
      );
    }
    if (options.autoMigrate !== undefined && typeof options.autoMigrate !== "boolean") {
      throw new MemoryValidationError("Invalid PostgreSQL store options", [
        "autoMigrate: must be a boolean",
      ]);
    }
    const driver = new PostgresSqlDriver(pool, ownsPool, {
      schema,
      ...(options.retryAttempts !== undefined ? { retryAttempts: options.retryAttempts } : {}),
      ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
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
    this.schema = schema;
    this.pool = pool;
    this.ownsPool = ownsPool;
    this.autoMigrate = options.autoMigrate ?? true;
    this.migrations = options.migrations ?? POSTGRES_MIGRATIONS;
  }

  async migrate(): Promise<{ readonly applied: readonly string[] }> {
    const options: PostgresMigrationOptions = {
      schema: this.schema,
      migrations: this.migrations,
    };
    const result = await runPostgresMigrations(this.pool, options);
    this.migrationPromise = Promise.resolve();
    return result;
  }

  protected override async beforeReady(): Promise<void> {
    if (!this.migrationPromise) {
      if (!this.autoMigrate) {
        throw new MemoryStoreUnavailableError(
          "PostgreSQL memory schema is not migrated; call migrate() before use",
          false,
        );
      }
      this.migrationPromise = this.migrate().then(() => undefined);
    }
    await this.migrationPromise;
  }
}

export function createPostgresMemoryStore(
  options: PostgresMemoryStoreOptions,
): PostgresMemoryStore {
  return new PostgresMemoryStore(options);
}

export {
  POSTGRES_MIGRATIONS,
  runPostgresMigrations,
  validateSchemaName,
  type PostgresMigration,
  type PostgresMigrationOptions,
} from "./migrations.js";
export type { Pool } from "pg";
