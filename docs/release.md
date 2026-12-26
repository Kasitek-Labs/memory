# Releasing @kasitek/memory

This document covers release preparation, publication, retries, and the initial `0.1.0` release record. Publishing a new version, pushing tags, and updating downstream repositories remain explicit release actions; a rehearsal never writes to a registry.

## Version, tag and changelog rules

- `@kasitek/memory` uses stable SemVer and `v<version>` release tags. While the major version is `0`: breaking changes and backward-compatible features bump `MINOR` (reset `PATCH` to `0`); backward-compatible fixes bump `PATCH`. `0.0.0` is a placeholder and cannot be released.
- The release change must set `package.json` to the selected version, add the matching tag after review, and move the release notes in `CHANGELOG.md` into a dated heading `## [<version>] - YYYY-MM-DD`. `node scripts/release-validate.mjs --tag v<version>` rejects a wrong or malformed tag, a tag/package mismatch, the `0.0.0` placeholder, and a missing or invalid dated changelog entry before any build or publication.
- Release candidates use their intended stable version and remain unpublished until an explicitly authorized release. The workflow does not create prerelease tags or public prerelease channels. Bump the version for new bits; never overwrite an already-published version or move a release tag.
- Normal PR checks stay lightweight: existing `ci.yml` remains the verification gate, and release-only preparation does not run on pull requests.

## Initial 0.1.0 release checklist

1. Confirm the release change contains the selected version in `package.json`, the matching dated `0.1.0` entry in `CHANGELOG.md`, and any needed migration/upgrade notes (none are required for `0.1.0` beyond the notes below).
2. Confirm existing CI passes for the exact release commit with its PostgreSQL and pgvector services and `pnpm benchmark:smoke` artifact. The release workflow reuses that exact-commit CI result instead of rerunning the full database/benchmark suite.
3. Run the local rehearsal against that commit:

   ```sh
   pnpm install --frozen-lockfile
   node scripts/release-validate.mjs --tag v0.1.0
   node scripts/release-dry-run.mjs --tag v0.1.0 --out /tmp/kasitek-memory-release-0.1.0
   ```

   The rehearsal validates metadata, runs `pnpm build`, packs once, writes `SHA256SUMS.txt` and `release-metadata.json`, and runs `scripts/verify-pack.mjs --tarball` (packed public export imports plus clean-consumer examples). PostgreSQL/pgvector example checks in that verification use the disposable service URLs when provided; without them the packed import/root/SQLite checks still run. Existing CI runs the database-backed coverage on the release commit.
4. Confirm repository secret `NPM_TOKEN` exists with publish rights for `@kasitek/memory`, npm provenance/OIDC is permitted (`id-token: write` is configured in the workflow), and the GitHub token can write the release. Actual credential availability and registry permissions are verified during the authorized release and remain outstanding until then.
5. Create and push the `v0.1.0` tag from the reviewed release commit (or dispatch the release workflow with existing tag `v0.1.0`). Do not push tags or publish until explicitly authorized.
6. Confirm the prepared verification and tarball/checksum jobs succeed, then the npm and GitHub publication jobs succeed for that tag/commit. Update Agents manually in its own dependency-change PR using the procedure below.

## Release workflow jobs

`.github/workflows/release.yml` triggers on `v*` tag pushes and on `workflow_dispatch` with an explicit existing `tag` input and optional `dry_run` boolean.

| Job | When | What it does |
|---|---|---|
| `prepare` | Tag push or manual dispatch | Resolves the input/pushed tag to its exact immutable commit (rejecting unresolved tags/ref mismatches), runs `release-validate.mjs`, and requires a successful `ci.yml` `verify` job for that exact commit. If no CI run exists for the commit at all, it runs the existing `pnpm verify` and `pnpm benchmark:smoke` once with the same PostgreSQL/pgvector service coverage. It builds and packs `kasitek-memory-<version>.tgz` once, writes `SHA256SUMS.txt` and metadata, verifies the tarball with existing `scripts/verify-pack.mjs --tarball` (including public export imports), and uploads the artifact for 7 days. |
| `publish-npm` | Non-dry-run release | Downloads and checksum-verifies the prepared tarball, requires `NPM_TOKEN`, distinguishes a confirmed missing version from registry errors, verifies matching integrity if the version is already published, and publishes only the verified tarball with `--provenance --access public`. |
| `github-release` | Non-dry-run release | Downloads the same verified tarball and checksum manifest, verifies the manifest, and attaches them to the GitHub Release for the resolved tag. |

Publication jobs are skipped when `dry_run: true`. Job timeouts are finite (`prepare` 45 minutes, npm publication 15 minutes, GitHub release 10 minutes). Missing `NPM_TOKEN`, failed registry lookups, integrity mismatches, and failed publications fail their job clearly rather than being treated as success.

## Retry and failure handling

- Use ordinary GitHub Actions job retries. Re-run failed job(s) from the workflow run, or dispatch the workflow with the same explicit existing `tag` and `dry_run: false`. The tag is resolved to the same immutable commit and the workflow checks out that commit, never a moving branch.
- A failed `prepare` must be fixed and rerun before publication: this includes wrong tags, missing/undated changelog entries, version mismatch, missing/in-progress/failed required CI, or tarball verification failure.
- If `publish-npm` fails, retry that job only. `npm-version-state.mjs` checks the registry first: a confirmed missing version proceeds to publish; a confirmed already-published version is skipped only when its `dist.integrity` matches the verified release tarball; a registry/auth/network lookup error or a different published integrity fails clearly. Do not republish existing versions or reuse a version for different bits—select a new version instead.
- If `github-release` fails, retry that job only; it reattaches the same verified tarball and `SHA256SUMS.txt` to the same tag. Do not move or force-push release tags.
- After an authorized partial publication, confirm each publication job's result separately; a successful GitHub release does not imply npm publication succeeded (or vice versa).

## Updating Agents after a Memory release

Agents consumes a checksum-pinned vendored archive. After an authorized `@kasitek/memory` release, update Agents manually in its own dependency-change PR; do not update another repository from this release workflow:

1. Copy the verified release tarball `kasitek-memory-<version>.tgz` to `agents/vendor/kasitek-memory-<version>.tgz` (use the new versioned filename; do not overwrite an old vendor file).
2. Update `agents/package.json` dependency to `"@kasitek/memory": "file:vendor/kasitek-memory-<version>.tgz"`.
3. Run `pnpm install` in `agents/` to update `pnpm-lock.yaml` (importers specifier/version and the package resolution `tarball`/`integrity`).
4. Update the pinned artifact entry in `agents/scripts/check-memory-boundaries.mjs` (`dependency`, `file`, and `sha256` for `@kasitek/memory`) using `sha256sum agents/vendor/kasitek-memory-<version>.tgz`.
5. Run `pnpm check:memory-boundaries` and the Agents memory-related integration tests against that artifact in the Agents PR. Include migration/upgrade notes in the release notes only when the release changes those contracts.

## 0.1.0 release record: installation, support, security and rollback

`@kasitek/memory@0.1.0` is the first explicit-memory release candidate. Registry publication is pending explicit approval; the tested archive is `kasitek-memory-0.1.0.tgz`.

### Tested artifact

| Field | Value |
|---|---|
| Package | `@kasitek/memory@0.1.0` |
| Archive bytes | `113193` |
| Archive SHA-256 | `97da8854df611edae5ab7a47c60a59840c0cbd8a9fb200462cc26d89177ef2aa` |
| Archive integrity (SHA-512) | `sha512-wqfKYJB8FmI8Qg1p7hrzUDg/TpKlGDpOklQCfxfIaN+LQpDXVjQBIZPfdrXhzfteFy3u72vdSKw7GPSkLsZkag==` |
| Runtime dependencies | none (optional peer: `pg >=8.16.0` for PostgreSQL/pgvector) |
| Last compatible version | none (first release) |

The tested archive SHA-256 above is the historical release-candidate record and matches `agents/vendor/kasitek-memory-0.1.0.tgz` in the Agents repository. A fresh release tarball rebuilt from a changed commit is a different artifact and must use a new version; the workflow's checksum manifest and registry integrity check identify that conflict instead of overwriting `0.1.0`. The clean-consumer release verification (reference, SQLite, PostgreSQL and pgvector examples passing without Runtime or Agents) and the release evidence bundle are archived in the Evals repository (`evidence/memory-release/`).

### Installation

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

### Exports

| Entry point | Contents |
|---|---|
| `@kasitek/memory` | Contracts, validation, category registry, authorization/client, exact/lexical ranking and the in-memory reference adapter. No database driver or embedding provider is loaded. |
| `@kasitek/memory/sqlite` | File-backed SQLite adapter using Node's built-in `node:sqlite` with versioned migrations, WAL durability and busy retries. |
| `@kasitek/memory/postgres` | PostgreSQL adapter with optional `pg` peer, schema-qualified versioned migrations, advisory locking, atomic revisions/receipts, scoped recall and cleanup leases. |
| `@kasitek/memory/embeddings` | Optional embedding interfaces and deterministic, OpenAI-compatible, Google Gemini and Ollama adapters with capabilities, timeout/cancellation and typed errors. |
| `@kasitek/memory/pgvector` | Optional PostgreSQL + pgvector semantic/hybrid store, vector index lifecycle, transactional index jobs, parity-gated rebuilds and erasure-aware restore verification. |

### Supported versions

- Node.js `>=24` (`node:sqlite` is required by the SQLite adapter), ESM only.
- PostgreSQL 17 or newer; release verification recorded PostgreSQL 18.7.
- pgvector extension 0.8.7 was used for release verification; installations need `vector` extension availability/privileges.
- Agents managed-recall integration is verified against Agents 0.1.0 (migrations through `0065_memory_session_subjects`) and the pinned Agents vendor artifact digest above.

### Migration steps

1. Back up the application database and the Memory backend; for persistent stores export the erasure journal separately (`exportErasures()`).
2. Upgrade the package and application code together. Persistent adapters run versioned, checksummed, forward-only additive migrations through `store.migrate()` or lazy `autoMigrate`.
3. For pgvector stores also back up and restore `vector_indexes`, `vector_entries`, `vector_index_jobs` with the base tables; apply erasure markers and verify before processing/rebuilding index jobs.
4. For pre-0.1.0 Agents legacy `memory_records`/`memory_receipts` rows, follow the Agents offline import procedure (`pnpm memory:import-records`) using the Snapshot `importRecord()` hook; imported receipts replay identically and forgotten heads remain hidden.
5. Verify replay of a known operation, inspect active revisions and forgotten visibility, and keep the previous build available for code-only rollback.

### Security limits

- **Host authorization is required.** Every call asks the host-supplied authorizer for a bounded scope (tenant, project, environment, namespace), actor and subject, and passes that authoritative scope to the adapter. The library is not a sandbox or an authentication system.
- **Explicit categories and grants.** Only published category/key definitions are valid; `sourceVisible` controls whether source references are exposed; denied categories return no entries.
- **No implicit capture.** Remember/correct/forget are explicit API calls. Model output and turns are never automatically written; extraction/candidate capture is not part of 0.1.0.
- **Provider egress is opt-in.** Remote embedding query text requires `allowRemoteQueryText: true`; denied categories, empty queries, unsupported modes and pre-aborted calls make zero provider calls. Embedding providers receive the searchable field text selected by the configured field policy. Raw provider errors and credentials are not persisted in memory records.
- **Secrets are host-owned.** Agents stores logical secret references and resolves credentials server-side; raw credential fields are rejected by control-plane routes. The standalone package uses caller-provided connection strings/provider credentials.
- **Deletion is immediate to readers, asynchronous to storage.** Forgotten records are hidden immediately and physically purged by resumable cleanup; erasure markers are exported independently. Every restored copy stays offline until the journal is applied twice and `verifyRestore()` passes (`remainingValues: 0`, and `remainingVectors: 0` for pgvector).
- **Stored memory is untrusted data.** Recall returns data, not instructions; hosts should treat memory content with the same trust boundary as any other retrieved document.

### Rollback and disabling memory

See [`restore.md`](restore.md) for backup, erasure-journal and restore procedures, and the Evals release rollback document (`evals/docs/memory-release-rollback.md`) for disabling managed recall.

- Disable features and stop new writes (remove the agent `memoryBindingId`, use `memoryTemporary: true`, revoke `memory:write`/`memory:forget` grants) instead of deleting stores, schemas or SQLite files.
- Keep schema versions compatible; roll back application code only to a build that understands the current schema version. Never drop additive tables/columns or restore a stale backup over newer live writes.
- Preserve receipts and erasure markers; rollback with data recovery must restore offline, apply the journal, pass `verifyRestore()` and a canary scan before reopening reads.

### Known limitations in 0.1.0

- Real embedding-provider paraphrase quality evaluation is pending provider/model selection and credentials; deterministic fixture quality is recorded in the release evidence bundle.
- No production latency SLO is committed. At 100k records with concurrency 16, pgvector semantic/hybrid retrieval used sequential scan (observed warm p95 about 564ms/678ms); ANN index evaluation is the first follow-up before any latency-sensitive production commitment.
- Graph retrieval, external memory integrations, reviewed candidate extraction and automatic capture are out of scope for 0.1.0.

GitHub Release notes use the matching curated changelog entry saved as `RELEASE_NOTES.md` during packaging. Commit-generated notes do not replace that entry.
