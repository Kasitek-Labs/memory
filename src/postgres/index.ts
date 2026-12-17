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
  /** @internal Additional schemas included in search_path for extension-backed adapters. */
  readonly searchPathExtraSchemas?: readonly string[];
}

export class PostgresMemoryStore extends SqlMemoryStore {
  readonly schema: string;
  protected readonly pool: Pool;
  protected readonly ownsPool: boolean;
  protected readonly autoMigrate: boolean;
  protected readonly migrations: readonly PostgresMigration[];
  protected migrationPromise?: Promise<void>;
  private readonly pgDriver: PostgresSqlDriver;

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
      ...(options.searchPathExtraSchemas !== undefined
        ? { extraSchemas: options.searchPathExtraSchemas }
        : {}),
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
    this.pgDriver = driver;
    this.autoMigrate = options.autoMigrate ?? true;
    this.migrations = options.migrations ?? POSTGRES_MIGRATIONS;
  }

  /** @internal Adds an extension schema to subsequent transaction search paths. */
  protected addSearchPathSchema(schema: string): void {
    this.pgDriver.addExtraSchema(schema);
  }

  protected async runMigrations(): Promise<{ readonly applied: readonly string[] }> {
    const options: PostgresMigrationOptions = {
      schema: this.schema,
      migrations: this.migrations,
    };
    return runPostgresMigrations(this.pool, options);
  }

  async migrate(): Promise<{ readonly applied: readonly string[] }> {
    const result = await this.runMigrations();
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
      const pending = this.migrate().then(() => undefined);
      this.migrationPromise = pending;
      void pending.catch(() => {
        if (this.migrationPromise === pending) this.migrationPromise = undefined;
      });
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
