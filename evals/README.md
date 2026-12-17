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

## Real-provider evaluation runner (MEM-38; credentials pending)

`scripts/embedding-quality.mjs` runs the same frozen corpus against pgvector with an explicitly selected provider/model. It refuses to make provider calls when required configuration is missing: it prints a JSON `status: "blocked"` object listing missing inputs and exits `2`. Once a provider/model/dimensions, optional credential and `MEMORY_TEST_PGVECTOR_URL` are supplied:

```sh
# OpenAI-compatible provider (example; pin the model/dimensions for the trial)
MEMORY_TEST_PGVECTOR_URL=postgres://user:pass@localhost:5433/memory \
OPENAI_API_KEY=... \
MEMORY_EMBEDDING_PROVIDER=openai \
MEMORY_EMBEDDING_MODEL=text-embedding-3-small \
MEMORY_EMBEDDING_MODEL_VERSION=text-embedding-3-small \
MEMORY_EMBEDDING_DIMENSIONS=1536 \
MEMORY_EMBEDDING_PRICE_PER_MILLION_TOKENS=0.02 \
node scripts/embedding-quality.mjs --out benchmarks/results/provider-quality-openai.json

# Google Gemini uses GEMINI_API_KEY or GOOGLE_API_KEY; Ollama needs no credential and defaults to http://127.0.0.1:11434
node scripts/embedding-quality.mjs --provider google --model embed-001 --dimensions 768 --out benchmarks/results/provider-quality-google.json
node scripts/embedding-quality.mjs --provider ollama --model nomic-embed-text --dimensions 768 --out benchmarks/results/provider-quality-ollama.json

# Deterministic CI replay (no provider credential; uses fixture concepts)
MEMORY_TEST_PGVECTOR_URL=postgres://user:pass@localhost:5433/memory \
node scripts/embedding-quality.mjs --provider deterministic --out benchmarks/results/provider-quality-deterministic.json
```

Exit codes: `0` report passed every predeclared gate; `1` gate failed or evaluation errored; `2` blocked on missing configuration/credentials (no network calls).

### Predeclared gates (defined before the trial)

`semantic` and `hybrid` paraphrase recall must exceed `lexical`; `semantic` and `hybrid` no-match false positives must be `0`; unauthorized, stale and forgotten inclusions must be `0` across modes; main-corpus query failures and unexpected degraded reads must be `0`; and all failure-mode replays must pass. Deterministic defaults are never changed by a trial result. No production latency SLO is assumed from this trial.

### Report fields

The JSON report records pinned provider capabilities (`provider`, `model`, `modelVersion`, `dimensions`), `fixtureVersion`, `k`, `predeclaredGates`, per-mode `paraphraseRecall`, `microPrecision`/`microRecall`, `noMatchFalsePositives`, `unauthorizedInclusions`, `staleInclusions`, `forgottenInclusions`, p95 latency, embedding query calls/characters, setup/query characters, estimated tokens and USD cost (when a price per million tokens is supplied), per-case expected/returned IDs with safe per-case revision IDs (`returnedRevisions[].revision` as `g<generation>.r<revision>`), `failures` (technical/provider errors, separately from grading misses), `degradedReads` (separately), and `failureModes` replays:

- unavailable provider fails required semantic recall with typed `provider_unavailable`; opt-in lexical fallback returns a live lexical match and reports a degraded read;
- revoked category permission returns no entries with zero provider calls;
- delayed index update keeps the live record visible lexically while semantic waits for indexing, then returns it after processing jobs;
- stale correction returns only the corrected revision (`g1.r2`), never `g1.r1`;
- forgotten record is hidden from semantic recall and inspect after cleanup.

The deterministic test suite verifies the runner (including missing-credential blocking and all failure-mode replays) when `MEMORY_TEST_PGVECTOR_URL` is set.
