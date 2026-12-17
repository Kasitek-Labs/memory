# Release 0.1.0: installation, support, security and rollback

`@kasitek/memory@0.1.0` is the first explicit-memory release candidate. Registry publication is pending explicit approval and npm authentication; the tested archive is `kasitek-memory-0.1.0.tgz`.

## Tested artifact

| Field | Value |
|---|---|
| Package | `@kasitek/memory@0.1.0` |
| Archive bytes | `113193` |
| Archive SHA-256 | `97da8854df611edae5ab7a47c60a59840c0cbd8a9fb200462cc26d89177ef2aa` |
| Archive integrity (SHA-512) | `sha512-wqfKYJB8FmI8Qg1p7hrzUDg/TpKlGDpOklQCfxfIaN+LQpDXVjQBIZPfdrXhzfteFy3u72vdSKw7GPSkLsZkag==` |
| Runtime dependencies | none (optional peer: `pg >=8.16.0` for PostgreSQL/pgvector) |
| Last compatible version | none (first release) |

The tested archive SHA-256 matches `agents/vendor/kasitek-memory-0.1.0.tgz` in the Agents repository. The clean-consumer release verification (reference, SQLite, PostgreSQL and pgvector examples passing without Runtime or Agents) and the MEM-29 release evidence bundle are archived in the Evals repository (`evidence/memory-release/`).

## Installation

Requires Node.js 24 or newer (release verification used Node v26.8.1) and an ESM project.

```sh
# After registry publication:
npm install @kasitek/memory@0.1.0

# Or from the tested offline archive:
npm install ./kasitek-memory-0.1.0.tgz

# PostgreSQL and pgvector adapters additionally need the optional peer:
npm install pg
```

Quick check with only the reference in-memory adapter:

```sh
node examples/scheduling.mjs
node examples/persistence.mjs --adapter memory
node examples/persistence.mjs --adapter sqlite
```

PostgreSQL (install `pg` and provide a database URL) and optional pgvector (database with the `vector` extension) examples:

```sh
MEMORY_TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/memory \
  node examples/persistence.mjs --adapter postgres --url "$MEMORY_TEST_POSTGRES_URL"

MEMORY_TEST_PGVECTOR_URL=postgres://user:pass@localhost:5433/memory \
  node examples/retrieval.mjs --url "$MEMORY_TEST_PGVECTOR_URL"
```

## Exports

| Entry point | Contents |
|---|---|
| `@kasitek/memory` | Contracts, validation, category registry, authorization/client, exact/lexical ranking and the in-memory reference adapter. No database driver or embedding provider is loaded. |
| `@kasitek/memory/sqlite` | File-backed SQLite adapter using Node's built-in `node:sqlite` with versioned migrations, WAL durability and busy retries. |
| `@kasitek/memory/postgres` | PostgreSQL adapter with optional `pg` peer, schema-qualified versioned migrations, advisory locking, atomic revisions/receipts, scoped recall and cleanup leases. |
| `@kasitek/memory/embeddings` | Optional embedding interfaces and deterministic, OpenAI-compatible, Google Gemini and Ollama adapters with capabilities, timeout/cancellation and typed errors. |
| `@kasitek/memory/pgvector` | Optional PostgreSQL + pgvector semantic/hybrid store, vector index lifecycle, transactional index jobs, parity-gated rebuilds and erasure-aware restore verification. |

## Supported versions

- Node.js `>=24` (`node:sqlite` is required by the SQLite adapter), ESM only.
- PostgreSQL 17 or newer; release verification recorded PostgreSQL 18.7.
- pgvector extension 0.8.7 was used for release verification; installations need `vector` extension availability/privileges.
- Agents managed-recall integration is verified against Agents 0.1.0 (migrations through `0065_memory_session_subjects`) and the pinned Agents vendor artifact digest above.

## Migration steps

1. Back up the application database and the Memory backend; for persistent stores export the erasure journal separately (`exportErasures()`).
2. Upgrade the package and application code together. Persistent adapters run versioned, checksummed, forward-only additive migrations through `store.migrate()` or lazy `autoMigrate`.
3. For pgvector stores also back up and restore `vector_indexes`, `vector_entries`, `vector_index_jobs` with the base tables; apply erasure markers and verify before processing/rebuilding index jobs.
4. For pre-0.1.0 Agents legacy `memory_records`/`memory_receipts` rows, follow the Agents MEM-21A offline import procedure (`pnpm memory:import-records`) using the Snapshot `importRecord()` hook; imported receipts replay identically and forgotten heads remain hidden.
5. Verify replay of a known operation, inspect active revisions and forgotten visibility, and keep the previous build available for code-only rollback.

## Security limits

- **Host authorization is required.** Every call asks the host-supplied authorizer for a bounded scope (tenant, project, environment, namespace), actor and subject, and passes that authoritative scope to the adapter. The library is not a sandbox or an authentication system.
- **Explicit categories and grants.** Only published category/key definitions are valid; `sourceVisible` controls whether source references are exposed; denied categories return no entries.
- **No implicit capture.** Remember/correct/forget are explicit API calls. Model output and turns are never automatically written; extraction/candidate capture is not part of 0.1.0.
- **Provider egress is opt-in.** Remote embedding query text requires `allowRemoteQueryText: true`; denied categories, empty queries, unsupported modes and pre-aborted calls make zero provider calls. Embedding providers receive the searchable field text selected by the configured field policy. Raw provider errors and credentials are not persisted in memory records.
- **Secrets are host-owned.** Agents stores logical secret references and resolves credentials server-side; raw credential fields are rejected by control-plane routes. The standalone package uses caller-provided connection strings/provider credentials.
- **Deletion is immediate to readers, asynchronous to storage.** Forgotten records are hidden immediately and physically purged by resumable cleanup; erasure markers are exported independently. Every restored copy stays offline until the journal is applied twice and `verifyRestore()` passes (`remainingValues: 0`, and `remainingVectors: 0` for pgvector).
- **Stored memory is untrusted data.** Recall returns data, not instructions; hosts should treat memory content with the same trust boundary as any other retrieved document.

## Rollback and disabling memory

See [`restore.md`](restore.md) for backup, erasure-journal and restore procedures, and the Evals release rollback document (`evals/docs/memory-release-rollback.md`) for disabling managed recall.

- Disable features and stop new writes (remove the agent `memoryBindingId`, use `memoryTemporary: true`, revoke `memory:write`/`memory:forget` grants) instead of deleting stores, schemas or SQLite files.
- Keep schema versions compatible; roll back application code only to a build that understands the current schema version. Never drop additive tables/columns or restore a stale backup over newer live writes.
- Preserve receipts and erasure markers; rollback with data recovery must restore offline, apply the journal, pass `verifyRestore()` and a canary scan before reopening reads.

## Known limitations in 0.1.0

- Real embedding-provider paraphrase quality evaluation (MEM-38) is pending provider/model selection and credentials; deterministic fixture quality is recorded in the release evidence bundle.
- No production latency SLO is committed. At 100k records with concurrency 16, pgvector semantic/hybrid retrieval used sequential scan (observed warm p95 about 564ms/678ms); ANN index evaluation is the first follow-up before any latency-sensitive production commitment.
- Graph retrieval, external memory integrations, reviewed candidate extraction and automatic capture are out of scope for 0.1.0.
