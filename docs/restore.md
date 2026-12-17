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

`verifyRestore()` fails if markers are not applied, erased generations still have value copies, an erased generation is still active, or the journal has a missing interval. Only reopen reads after it returns `verified: true`.

5. Scan the restored schema for the synthetic canary value used in the drill to confirm no value-bearing copy remains in `revisions`.
6. Record the backup timestamp, journal checkpoint, applied marker count, verification result and operator in the release record.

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

## Rollback

Never delete a live Memory schema to roll back an application. Keep the schema compatible, disable new writes if needed, preserve deletion markers and receipts, and roll back only to a build that understands the current schema version. Restores that cannot establish full erasure coverage stay offline until reconciled.
