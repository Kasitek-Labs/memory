# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- Prevent stale PostgreSQL expiry inspection from expiring a concurrently corrected record; serialize inspection and fence only the observed record version.

## [0.1.0] - 2026-12-26

Initial explicit-memory release candidate for `@kasitek/memory`; registry publication is pending explicit approval.

### Included

- Host-authorized scoped explicit memory with immutable categories, bounded recall, correction with revision preconditions, immediate logical forgetting and resumable cleanup.
- In-memory reference adapter, file-backed SQLite adapter and PostgreSQL adapter with versioned checksummed migrations, advisory locking, transactions and optional `pg` peer dependency.
- Optional embedding interfaces/adapters (deterministic, OpenAI-compatible, Google Gemini, Ollama) with timeout/cancellation, typed errors and opt-in remote query-text egress.
- Semantic/hybrid retrieval with deterministic fusion and optional PostgreSQL + pgvector index lifecycle, transactional index jobs, parity-gated rebuilds and erasure-aware restore verification.
- Erasure journal export/application, `verifyRestore()` offline restore verification and idempotent `importRecord()` snapshot hook for offline legacy migrations.
- Reproducible retrieval benchmark and versioned paraphrase fixture; release evidence bundle and gate in Spectra.
- Tagged release workflow with tag/version/dated-changelog validation, exact-commit CI gating, single verified tarball packaging with checksums, npm provenance, and documented rehearsal/retry/vendor-update procedures.

### Release verification

- Tested archive: `kasitek-memory-0.1.0.tgz`, 113,193 bytes, SHA-256 `97da8854df611edae5ab7a47c60a59840c0cbd8a9fb200462cc26d89177ef2aa`, integrity `sha512-wqfKYJB8FmI8Qg1p7hrzUDg/TpKlGDpOklQCfxfIaN+LQpDXVjQBIZPfdrXhzfteFy3u72vdSKw7GPSkLsZkag==`.
- Clean consumer verification passed offline for the reference, SQLite, PostgreSQL and pgvector examples without Runtime or Agents; digest matches the Agents pinned vendor artifact.
- SQLite, PostgreSQL and pgvector restore drills verified idempotent erasure-journal replay with zero remaining values/vectors and clean canary scans.
- Last compatible version: none (first release).

### Known limitations

- Real embedding-provider quality evaluation awaits provider/model selection and credentials.
- No production latency SLO is committed; ANN index evaluation is a post-release follow-up for large pgvector datasets.
- Extraction, graph retrieval and external memory integrations are not included.

[Unreleased]: https://github.com/Kasitek-Labs/memory/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Kasitek-Labs/memory/releases/tag/v0.1.0
