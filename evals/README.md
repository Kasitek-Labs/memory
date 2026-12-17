# Retrieval evaluation fixtures

`retrieval-paraphrase.json` is a versioned synthetic corpus for the Memory retrieval quality gate (MEM-26 fixture semantics and MEM-38 paraphrase evaluation). It contains no customer data, uses stable fixture IDs, pins the deterministic provider/model/version and dimensions, defines independent trials per tenant/subject, and includes negative-control no-match queries.

## Deterministic CI run

```sh
pnpm test test/retrieval-quality.test.ts
```

The fixture target needs no model, server or database. It:

1. Validates the fixture and rejects missing expectations, duplicate trial/record/query IDs, cross-trial record reuse, unknown expected IDs and trials without a negative control.
2. Seeds each trial independently in a fresh store, indexes deterministic vectors, and runs each query in lexical, semantic and hybrid modes with `k = 3`.
3. Grades returned fixture IDs against expectations, including unauthorized IDs from outside the trial.
4. Reports micro precision/recall, paraphrase recall, no-match false positives, embedding query calls/characters and p95 latency per mode.
5. Replays delayed index updates, revoked category permission, provider unavailability and forgetting as failure-mode checks.

Release gates enforced by the test: semantic and hybrid paraphrase recall must exceed lexical, semantic and hybrid must have zero no-match false positives and zero unauthorized/stale/forgotten inclusions, and lexical mode must make zero embedding calls.

A mutated correct case with a forbidden/foreign expected or returned ID must fail both fixture validation and the grader.

## Real-provider evaluation (deferred)

Real embedding quality runs require selected provider credentials and pinned models. Reuse the same corpus semantics, pin the provider/model version in the report, and record recall@k, precision@k, no-match false positives, p95 latency, embedding cost and degraded reads separately from deterministic correctness. Do not change defaults from a trial that weakens isolation, stale/forgotten exclusion or no-match precision.
