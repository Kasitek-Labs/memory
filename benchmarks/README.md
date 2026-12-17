# Retrieval benchmark (MEM-28)

`retrieval-benchmark.mjs` is the reproducible Memory retrieval benchmark. It reuses the versioned synthetic fixture semantics in `evals/retrieval-paraphrase.json` (provider/model/dimension/concepts, field policy, searchable fields and calibrated threshold) without depending on the Evals repository or a model.

## Commands

```sh
pnpm build
pnpm benchmark:smoke
pnpm benchmark --suite baseline
# targeted smoke / matrix overrides
pnpm benchmark --suite smoke --scale 100 --concurrency 1,2 --out /tmp/bench.json
```

`benchmark:smoke` writes `benchmarks/results/smoke.json` (ignored by git; uploaded by CI). `--suite baseline` defaults to the documented release matrix: scales `1k/10k/100k`, concurrency `1/16`, `100` warmup queries, `1,000` measured queries per cell, three repeats, all adapters and modes. Override flags: `--scale`, `--concurrency`, `--warmup`, `--queries`, `--repeats`, `--timeout-ms`, `--pool-size`, `--adapters`, `--modes`, `--seed`, `--out`, `--no-queries`, `--json`.

PostgreSQL and pgvector adapters run when `MEMORY_TEST_POSTGRES_URL` and `MEMORY_TEST_PGVECTOR_URL` are set; otherwise they are listed in `skippedAdapters` with the missing variable. Memory and SQLite always run offline.

## Dataset and query mix

- Seeded deterministic generator: `mulberry32(sha256(seed:dataset:scale))`.
- One high-volume tenant (`tenant-000`, ~50% of records) plus 24 small skewed tenants; subjects hold 1–3 records across `preferred-slot`, `backup-slot` and `preferred-language`.
- Deterministic query mix in equal proportions: exact key lookup, common lexical (`morning`), rare lexical (`Europe/Paris`) and miss (`unmatched-benchmark-term`). Query selection is seeded from `mulberry32(sha256(seed:queries:scale:count))`.
- Every query records its scope, subject, request and expected visible logical keys. The same seed produces identical `datasetDigest` and `expectedSetsDigest` across adapters and runs.

## Manifest

The result manifest includes:

- fixture version and provider/model/dimensions/threshold semantics;
- config: seed, scales, concurrency, warmup/measured queries, repeats, timeout, pool size, adapters and modes;
- hardware and environment: CPU model/count, total/free memory, platform/arch, Node version, git revision/dirty flag, package version and captured PostgreSQL server versions;
- per-scale dataset metadata and query expectations (`queries` included unless `--no-queries`);
- representative database plans: SQLite `EXPLAIN QUERY PLAN`, PostgreSQL `EXPLAIN (FORMAT JSON)` and pgvector semantic candidates plan (or explicit in-memory note);
- result cells per adapter/mode/scale/concurrency with:
  - `supported`/`reason` (semantic/hybrid on non-pgvector adapters are reported as unsupported rather than failed);
  - separated `cold` (first query after client cache reset before warmup) and `warm` (after warmup) latency p50/p95/p99/min/max/mean, sample counts, failures and timeouts;
  - `quality`: micro precision/recall and empty-expected-set false positives separately;
  - `denominators`: measured/successful/failed/timed-out attempts, expected/returned/correct items, empty expected attempts, duplicate returned keys;
  - estimated Memory token counts per query and total;
  - explicit failure records (query ID/kind/error/timeout) — failed queries are never dropped;
- `summary` totals, skipped adapters and failed-query count.

The no-memory baseline (`adapter: "none"`, `mode: "none"`) is reported per scale/concurrency with zero returned items and latency marked not applicable.

## Baseline release evidence

Run `pnpm benchmark --suite baseline` on the release hardware (with both database URLs set), archive the generated manifest with the release evidence bundle, and record whether scale/latency/plans justify adding ANN indexes (for example HNSW/IVFFlat per dimension/build) or further indexes. CI runs only the smoke dataset.
