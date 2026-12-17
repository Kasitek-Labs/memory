import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "initial schema",
    sql: `
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE partitions (
        partition_id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        namespace TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (store_id, tenant_id, project_id, environment, namespace, subject_type, subject_id)
      );

      CREATE TABLE heads (
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        key TEXT NOT NULL,
        record_id TEXT NOT NULL,
        category_version INTEGER NOT NULL CHECK (category_version >= 1),
        state TEXT NOT NULL CHECK (state IN ('active', 'forgotten', 'expired')),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (partition_id, category, key),
        UNIQUE (partition_id, record_id)
      );

      CREATE TABLE revisions (
        partition_id INTEGER NOT NULL,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        category_version INTEGER NOT NULL CHECK (category_version >= 1),
        value_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (partition_id, record_id, generation, revision),
        FOREIGN KEY (partition_id, record_id)
          REFERENCES heads(partition_id, record_id) ON DELETE CASCADE
      );

      CREATE INDEX revisions_by_expiry ON revisions(expires_at);
      CREATE INDEX revisions_by_record ON revisions(partition_id, record_id, generation);

      CREATE TABLE receipts (
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        actor_key TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('remember', 'correct', 'forget')),
        digest TEXT NOT NULL,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        status TEXT CHECK (status IS NULL OR status IN ('pending', 'complete', 'failed-retryable')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        completed_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (partition_id, actor_key, operation_id)
      );

      CREATE INDEX receipts_by_record ON receipts(partition_id, record_id, kind, generation);

      CREATE TABLE cleanup (
        task_id TEXT PRIMARY KEY,
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        kind TEXT NOT NULL CHECK (kind IN ('forget', 'expire')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        retry_at TEXT NOT NULL,
        lease_until TEXT,
        failure_code TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (partition_id, record_id, generation, kind)
      );

      CREATE INDEX cleanup_by_retry ON cleanup(retry_at, lease_until);

      CREATE TABLE erasures (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        deleted_at TEXT NOT NULL,
        UNIQUE (partition_id, record_id, generation)
      );
    `,
  },
];

function checksum(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function runSqliteMigrations(
  db: DatabaseSync,
  migrations: readonly SqliteMigration[] = SQLITE_MIGRATIONS,
): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const appliedRows = db
    .prepare("SELECT version, checksum FROM schema_migrations ORDER BY version")
    .all() as Array<{ version: number; checksum: string }>;
  const applied = new Map(
    appliedRows.map((row) => [Number(row.version), String(row.checksum)]),
  );
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version < 1) {
      throw new Error(`Invalid SQLite migration version: ${migration.version}`);
    }
    const digest = checksum(migration.sql);
    const existing = applied.get(migration.version);
    if (existing !== undefined) {
      if (existing !== digest) {
        throw new Error(`SQLite migration ${migration.version} checksum mismatch`);
      }
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare(
        "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(migration.version, migration.name, digest, new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original migration error.
      }
      throw error;
    }
    applied.set(migration.version, digest);
    newlyApplied.push(String(migration.version));
  }
  return newlyApplied;
}
