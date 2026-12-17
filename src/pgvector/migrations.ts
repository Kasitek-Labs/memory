import type { PostgresMigration } from "../postgres/migrations.js";

export const PGVECTOR_MIGRATIONS: readonly PostgresMigration[] = [
  {
    version: 2,
    name: "pgvector retrieval index",
    sql: `
      CREATE TABLE vector_indexes (
        build_id TEXT PRIMARY KEY,
        index_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        model_version TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions >= 1),
        field_policy_version TEXT NOT NULL,
        searchable_fields_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('building', 'active', 'retired')),
        created_at TEXT NOT NULL,
        activated_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX vector_indexes_active_identity
        ON vector_indexes(index_id)
        WHERE state = 'active';

      CREATE INDEX vector_indexes_identity_state ON vector_indexes(index_id, state);

      CREATE TABLE vector_entries (
        build_id TEXT NOT NULL REFERENCES vector_indexes(build_id) ON DELETE CASCADE,
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        embedding vector NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (build_id, partition_id, record_id, generation, revision)
      );

      CREATE INDEX vector_entries_by_record
        ON vector_entries(build_id, partition_id, record_id);

      CREATE TABLE vector_index_jobs (
        job_id TEXT PRIMARY KEY,
        build_id TEXT NOT NULL REFERENCES vector_indexes(build_id) ON DELETE CASCADE,
        partition_id INTEGER NOT NULL REFERENCES partitions(partition_id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        kind TEXT NOT NULL CHECK (kind IN ('upsert', 'delete')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        retry_at TEXT NOT NULL,
        lease_until TEXT,
        failure_code TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX vector_index_jobs_due
        ON vector_index_jobs(retry_at, lease_until, created_at);

      CREATE INDEX vector_index_jobs_build
        ON vector_index_jobs(build_id, kind, generation, revision);
    `,
  },
];
