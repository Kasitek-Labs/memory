# KasiTek Memory

Embeddable memory infrastructure for AI applications. Applications control what agents remember across sessions, who can recall it, and when it should be corrected or forgotten.

**Status** — Retrieval milestone. This repository contains an unpublished TypeScript package with in-memory, SQLite and PostgreSQL adapters, optional embedding providers, semantic/hybrid retrieval and an optional pgvector index adapter with deterministic tests. No package has been released to a registry, and managed Runtime/Agents integration, graph retrieval, external memory integrations and extraction are not implemented yet.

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

# Optional pgvector semantic/hybrid example
MEMORY_TEST_PGVECTOR_URL=postgres://user:pass@localhost:5433/memory \
  node examples/retrieval.mjs --url "$MEMORY_TEST_PGVECTOR_URL"
```

`pnpm verify` runs boundary checks, strict type checking, the build, tests, and packed-archive consumer checks for the in-memory and SQLite examples; packed PostgreSQL and pgvector examples also run when `MEMORY_TEST_POSTGRES_URL` and `MEMORY_TEST_PGVECTOR_URL` are set.

## Packages and exports

- `@kasitek/memory` — contracts, validation, categories, authorization/client, exact/lexical/semantic/hybrid ranking and the in-memory reference adapter. No database driver or embedding provider is loaded by this entry point.
- `@kasitek/memory/sqlite` — file-backed SQLite adapter using Node's built-in `node:sqlite`. It applies versioned migrations, serializes writers with `BEGIN IMMEDIATE`, and uses bounded busy retries.
- `@kasitek/memory/postgres` — PostgreSQL adapter with an optional `pg` peer dependency. It provides schema-qualified versioned migrations with advisory locking, atomic revisions/receipts, scoped recall and cleanup leases.
- `@kasitek/memory/embeddings` — optional embedding interfaces and adapters: deterministic fake, OpenAI-compatible, Google Gemini and Ollama, with capabilities, timeout/cancellation and typed errors.
- `@kasitek/memory/pgvector` — optional PostgreSQL + pgvector semantic store/index lifecycle. It extends the PostgreSQL adapter, queues index jobs transactionally, conditionally installs embeddings for live revisions, isolates model versions/dimensions, supports parity-gated rebuilds and applies erasure markers to vectors during restore.

The host binds a verified scope, actor, agent and subject before creating a client. Every call asks the host-supplied authorizer for a bounded scope and passes that scope to the adapter. Source references are only exposed when the authorizer grants `sourceVisible`.

## Retrieval notes

Semantic and hybrid recall are opt-in per client through a `retrieval` binding. Existing calls without `mode` keep their exact and lexical behavior. Remote query-text egress requires explicit `allowRemoteQueryText: true`; optional lexical fallback must be configured and is reported as `degraded`. Denied categories, empty queries, unsupported modes and pre-aborted calls make zero provider calls. See [`docs/retrieval.md`](docs/retrieval.md) for modes, RRF fusion, provider policy, pgvector lifecycle, rebuilds and evaluation guidance.

The versioned deterministic paraphrase fixture lives in [`evals/retrieval-paraphrase.json`](evals/retrieval-paraphrase.json) and runs with `pnpm test test/retrieval-quality.test.ts` without a model or server. Real-provider quality runs are deferred until credentials/models are selected and pinned.

## Benchmark

`pnpm benchmark:smoke` runs the reproducible MEM-28 retrieval benchmark offline (plus PostgreSQL/pgvector when `MEMORY_TEST_POSTGRES_URL`/`MEMORY_TEST_PGVECTOR_URL` are set) and writes a result manifest with cold/warm p50/p95/p99 latency, concurrency, quality denominators, empty-expected false positives, failures, token estimates, hardware configuration and representative database plans. The full 1k/10k/100k baseline matrix is `pnpm benchmark --suite baseline`; see [`benchmarks/README.md`](benchmarks/README.md). CI runs the smoke manifest as an artifact.

## Persistence notes

**SQLite**

- New database files are created with mode `0600` where the platform supports it. The adapter uses WAL mode and full synchronous durability.
- Intended for a single host and local file storage. Transactions use `BEGIN IMMEDIATE` plus a process-level file lock and busy timeout retries.
- Take consistent backups with the database closed/checkpointed or SQLite's online backup/`VACUUM INTO` support; do not copy only the main file while an active WAL may hold writes.

**PostgreSQL**

- Tested with PostgreSQL 17. The configured role needs privileges to create the chosen schema and tables.
- Migrations are versioned and checksummed, run in transactions, and coordinate concurrent runners with a PostgreSQL advisory lock.
- Use `await store.migrate()` or the default lazy auto-migration. The `pg` dependency is only loaded through this subpath.
- pgvector installations additionally need the `vector` extension available (and create/usage privileges or a preinstalled extension). Unavailable extensions produce a typed `vector_extension_unavailable` retrieval error; plain PostgreSQL adapters are unaffected.

Both persistent adapters expose `sweep()` for resumable cleanup, plus `exportErasures()`, `applyErasureJournal()` and `verifyRestore()` for offline restore verification. They also expose an idempotent `importRecord()` snapshot hook for offline legacy migrations; it preserves an active head/revision and latest replayable receipt, and refuses to accept a value for a forgotten or expired head. The pgvector adapter extends restore verification to check removed vector entries. See [`docs/restore.md`](docs/restore.md) for the backup, import and erasure-journal restore procedure.

## Testing

`pnpm test` runs the deterministic suite. PostgreSQL integration tests run when `MEMORY_TEST_POSTGRES_URL` points at a disposable test database (plain PostgreSQL 17 for migrations, concurrency, restore and extension-unavailable coverage). pgvector integration tests run when `MEMORY_TEST_PGVECTOR_URL` points at a disposable database whose server provides `pgvector`; CI provisions both services.

Read [LICENSE](LICENSE) for the MIT license.
