# KasiTek Memory

Embeddable memory infrastructure for AI applications. Applications control what agents remember across sessions, who can recall it, and when it should be corrected or forgotten.

**Status** — Persistent library milestone. This repository contains an unpublished TypeScript package with in-memory, SQLite and PostgreSQL adapters and deterministic tests. No package has been released to a registry, and managed Runtime/Agents integration, embeddings, graph retrieval and extraction are not implemented yet.

## Try the examples

Requires Node 24 and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm build
node examples/scheduling.mjs
node examples/persistence.mjs --adapter memory
node examples/persistence.mjs --adapter sqlite
pnpm verify
```

The persistence example runs the same Thursday → Friday → forget flow against each adapter. SQLite and PostgreSQL close and reopen the store to prove restart recall.

```sh
# PostgreSQL example (install the optional pg peer dependency first with `pnpm add pg`)
MEMORY_TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/memory \
  node examples/persistence.mjs --adapter postgres --url "$MEMORY_TEST_POSTGRES_URL"
```

`pnpm verify` runs boundary checks, strict type checking, the build, tests, and packed-archive consumer checks for the in-memory and SQLite examples; the packed PostgreSQL example also runs when `MEMORY_TEST_POSTGRES_URL` is set.

## Packages and exports

- `@kasitek/memory` — contracts, validation, categories, authorization/client, ranking and the in-memory reference adapter. No database driver is loaded by this entry point.
- `@kasitek/memory/sqlite` — file-backed SQLite adapter using Node's built-in `node:sqlite`. It applies versioned migrations, serializes writers with `BEGIN IMMEDIATE`, and uses bounded busy retries.
- `@kasitek/memory/postgres` — PostgreSQL adapter with an optional `pg` peer dependency. It provides schema-qualified versioned migrations with advisory locking, atomic revisions/receipts, scoped recall and cleanup leases.

The host binds a verified scope, actor, agent and subject before creating a client. Every call asks the host-supplied authorizer for a bounded scope and passes that scope to the adapter. Source references are only exposed when the authorizer grants `sourceVisible`.

## Persistence notes

**SQLite**

- New database files are created with mode `0600` where the platform supports it. The adapter uses WAL mode and full synchronous durability.
- Intended for a single host and local file storage. Transactions use `BEGIN IMMEDIATE` plus a process-level file lock and busy timeout retries.
- Take consistent backups with the database closed/checkpointed or SQLite's online backup/`VACUUM INTO` support; do not copy only the main file while an active WAL may hold writes.

**PostgreSQL**

- Tested with PostgreSQL 17. The configured role needs privileges to create the chosen schema and tables.
- Migrations are versioned and checksummed, run in transactions, and coordinate concurrent runners with a PostgreSQL advisory lock.
- Use `await store.migrate()` or the default lazy auto-migration. The `pg` dependency is only loaded through this subpath.

Both persistent adapters expose `sweep()` for resumable cleanup, plus `exportErasures()`, `applyErasureJournal()` and `verifyRestore()` for offline restore verification. See [`docs/restore.md`](docs/restore.md) for the backup and erasure-journal restore procedure.

## Testing

`pnpm test` runs the deterministic suite. PostgreSQL integration tests run when `MEMORY_TEST_POSTGRES_URL` points at a disposable test database; CI provisions PostgreSQL 17 for this.

Read [LICENSE](LICENSE) for the MIT license.
