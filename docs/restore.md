# Backup, erasure journal and restore verification

Memory keeps forgotten records hidden immediately, but physical purge is asynchronous. Treat every restored copy as offline until newer erasure markers are applied and `verifyRestore()` passes. Never point live traffic at a restored store before verification.

## Erasure journal

Each persistent adapter records a monotonic erasure marker when a record generation is forgotten. Export the journal independently of database backups and store it somewhere the backup cannot erase:

```js
import { createPostgresMemoryStore } from "@kasitek/memory/postgres";

const source = createPostgresMemoryStore({
  connectionString: process.env.MEMORY_DATABASE_URL,
  schema: "memory",
});
const journal = await source.exportErasures(); // { sinceEventId: 0, checkpoint, markers }
await source.close();
```

For a full offline restore, export from event `0`. A journal with a missing event interval or a checkpoint beyond its last marker is rejected for restore verification.

## PostgreSQL restore drill

1. Take a `pg_dump` backup of the Memory schema (or the full database) **before** the forget you are testing.
2. Keep a fresh `exportErasures()` journal separately. After the forget, run cleanup (`sweep()`) and export the journal again.
3. Restore the backup into a disposable database or schema. Keep it offline.
4. Open the restored store and apply the journal twice, then verify:

```js
import { createPostgresMemoryStore } from "@kasitek/memory/postgres";

const restored = createPostgresMemoryStore({
  connectionString: process.env.MEMORY_RESTORE_DATABASE_URL,
  schema: "memory",
  autoMigrate: true,
});
await restored.applyErasureJournal(journal); // idempotent first replay
await restored.applyErasureJournal(journal); // replay is a no-op
const verdict = await restored.verifyRestore(journal);

if (!verdict.verified) {
  throw new Error(`Restore blocked: ${verdict.problems.join("; ")}`);
}
await restored.close();
```

`verifyRestore()` fails if markers are not applied, erased generations still have value copies, an erased generation is still active, or the journal has a missing interval. For `@kasitek/memory/pgvector` stores it also fails while any erased generation still has matching `vector_entries` (reported as `remainingVectors` and a problem message). `applyErasureJournal()` removes those vector entries before reads reopen. Only reopen reads after it returns `verified: true`.

5. Scan the restored schema for the synthetic canary value used in the drill to confirm no value-bearing copy remains in `revisions` (and, for pgvector stores, confirm `vector_entries` has no matching record generation).
6. For pgvector stores, back up and restore `vector_indexes`, `vector_entries` and `vector_index_jobs` with the base tables. Apply the erasure journal and pass `verifyRestore()` before reopening reads or processing/rebuilding vector index jobs; rebuilds must never publish erased generations.
7. Record the backup timestamp, journal checkpoint, applied marker count, verification result and operator in the release record.

## SQLite restore drill

1. Close the writer or run `VACUUM INTO 'backup.sqlite'`/the SQLite online backup API to obtain a consistent file while WAL is active.
2. Export the erasure journal separately with `exportErasures()`.
3. Copy the backup to a disposable path; open it offline:

```js
import { createSqliteMemoryStore } from "@kasitek/memory/sqlite";

const restored = createSqliteMemoryStore({
  databasePath: "/tmp/memory-restore.sqlite",
});
await restored.applyErasureJournal(journal);
await restored.applyErasureJournal(journal);
const verdict = await restored.verifyRestore(journal);
if (!verdict.verified) throw new Error(verdict.problems.join("; "));
await restored.close();
```

4. Scan the restored file for the canary value in `revisions.value_json` and confirm `verifyRestore()` reports `remainingValues: 0`.


## Offline legacy import

`SqlMemoryStore` (and therefore the SQLite, PostgreSQL and pgvector adapters) exposes `importRecord(request)` for offline migrations from another record store. Regular writes must still use `createMemoryClient`; this hook only recreates a pre-cutover snapshot.

- An `active` snapshot supplies the current revision payload, timestamps, actor and source.
- A `forgotten` or `expired` snapshot **must not** carry a value. Supply `erasedAt`, a pending `cleanup` task when cleanup has not completed, and the latest receipt with replay inputs.
- A supplied receipt is stored with a digest computed from the same command inputs a future client replay sends. Repeating the same operation id with the same payload therefore returns the imported receipt; reusing it with different input conflicts.
- Repeating the identical import returns `{ inserted: false }` and does not duplicate the head, revision, receipt, cleanup task or erasure marker. A differing snapshot for an existing record id fails.
- Record ids are used as supplied. Callers migrating into `@kasitek/memory` must verify they match the library's derived id for the same scope, subject, category and key before importing.

Example for an active record:

```js
import { createSqliteMemoryStore } from "@kasitek/memory/sqlite";

const store = createSqliteMemoryStore({ databasePath: "/var/lib/app/memory.sqlite" });
await store.importRecord({
  scope: { tenantId: "north", projectId: "operations", environment: "production", namespace: "field" },
  subject: { type: "customer", id: "c42" },
  recordId: "mem_...",
  categoryId: "appointment-preferences",
  categoryVersion: 1,
  key: "preferred-slot",
  generation: 1,
  revision: 1,
  state: "active",
  createdAt: "2026-12-17T10:00:00.000Z",
  updatedAt: "2026-12-17T10:00:00.000Z",
  current: {
    value: { weekday: "thursday", period: "morning", timeZone: "Africa/Johannesburg" },
    source: { type: "conversation-event", id: "evt-1" },
    actor: { kind: "user", id: "employee-7" },
    recordedAt: "2026-12-17T10:00:00.000Z",
    validFrom: "2026-12-17T10:00:00.000Z",
    expiresAt: "2027-03-17T10:00:00.000Z"
  },
  receipt: {
    actor: { kind: "user", id: "employee-7" },
    operationId: "op-1",
    kind: "remember",
    generation: 1,
    revision: 1,
    createdAt: "2026-12-17T10:00:00.000Z",
    replay: {
      value: { weekday: "thursday", period: "morning", timeZone: "Africa/Johannesburg" },
      source: { type: "conversation-event", id: "evt-1" }
    }
  }
});
await store.close();
```

## Rollback

Never delete a live Memory schema to roll back an application. Keep the schema compatible, disable new writes if needed, preserve deletion markers and receipts, and roll back only to a build that understands the current schema version. Restores that cannot establish full erasure coverage stay offline until reconciled.
