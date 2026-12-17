# Optional retrieval: embeddings, semantic and hybrid recall

Memory's exact and lexical recall needs no model, provider or database extension. Semantic and hybrid retrieval are opt-in through the `@kasitek/memory/embeddings` and `@kasitek/memory/pgvector` entry points. Core, SQLite and plain PostgreSQL load without an embedding client or `vector` extension.

## Modes and binding policy

`recall()` accepts `mode`:

| Mode | Behavior |
|---|---|
| `lexical` (default) | Existing exact-key plus lexical matching. Omitted `mode` keeps prior behavior. |
| `exact` | Only explicitly requested `keys`; query text is not sent to a provider. |
| `semantic` | Explicit keys plus semantic candidates above the calibrated similarity threshold. Lexical-only matches are omitted. |
| `hybrid` | Explicit keys first, then bounded lexical and semantic lists fused with reciprocal rank fusion `sum(1 / (60 + rank))`, ranks starting at 1. Ties break by recency then stable record ID. |

The host configures a `retrieval` binding on `createMemoryClient`:

```ts
import { createMemoryClient } from "@kasitek/memory";
import { createDeterministicEmbeddingProvider } from "@kasitek/memory/embeddings";

const client = createMemoryClient({
  store,
  clock,
  categories,
  authorizer,
  identity,
  retrieval: {
    provider,                      // EmbeddingProvider capabilities + query/document encoding
    fieldPolicyVersion: "fields-v1",
    allowRemoteQueryText: false,   // must be explicitly true for a remote provider
    timeoutMs: 5000,               // optional client-enforced timeout
    minSimilarity: 0.35,           // calibrated cosine threshold, [-1, 1], default 0.35
    fallback: "none",              // or "lexical" (opt-in; reported on the page)
  },
});
```

Policy guarantees:

- Denied categories, empty queries, unsupported modes, pre-aborted signals, disallowed remote egress and pre-provider identity mismatches make zero provider calls.
- Unsupported semantic requests fail with `MemoryRetrievalError` (`code: "retrieval_error"`, `reason` such as `unsupported_mode`, `egress_denied`, `identity_mismatch`, `provider_unavailable`, `timeout`, `aborted`, `malformed_vector`, `index_unavailable`, `vector_extension_unavailable`).
- Remote providers require `allowRemoteQueryText: true`. Credentials stay in provider configuration and are never passed through Memory contracts.
- `signal` on a `RecallQuery` cancels an in-flight call with `reason: "aborted"`.
- Only when `fallback: "lexical"` is configured does a provider, index, timeout, malformed-vector or egress failure degrade to lexical recall. Degraded pages include `degraded: [{ code, fallback: "lexical" }]`; failed provider messages are sanitized.
- Semantic candidates are rechecked against the live head, current generation/revision, recallable authorization/expiry and category grants before sorting and budget packing. A stale, expired, unauthorized, corrected or forgotten candidate cannot supply a value.
- Result ordering, zero budgets, duplicate candidates and packing remain deterministic. Reason codes add `semantic-match`, `lexical+semantic`, `explicit-key+semantic` and `explicit-key+lexical+semantic`.

Explicit keys keep priority in every mode. Semantic-only text recall requires a store implementing `querySemanticCandidates` (`@kasitek/memory/pgvector` provides it); SQLite and the in-memory reference adapter reject semantic/hybrid text recall with `unsupported_mode` before calling a provider. Explicit-key lookups with no text still work without a provider.

## Embedding providers

`@kasitek/memory/embeddings` exports:

- `createDeterministicEmbeddingProvider` — offline fake with deterministic normalized vectors and optional concept groups for paraphrase tests; no network or model.
- `createOpenAICompatibleEmbeddingProvider` — `/embeddings` protocol with batching, bearer auth and injectable `fetch`.
- `createGoogleGeminiEmbeddingProvider` — `batchEmbedContents` with task type/output dimensions.
- `createOllamaEmbeddingProvider` — local `/api/embed`, `remote: false` by default.

Every provider exposes `capabilities` (`provider`, `model`, `modelVersion`, `dimensions`, `remote`, `supportsQuery`, `supportsDocuments`, `maxBatchSize`) and separate `encodeQuery` / `encodeDocuments` methods. Vector identity includes provider, model, model version, dimensions and field policy version; queries fail with `identity_mismatch` when capabilities do not match the configured index identity. Malformed, non-finite, wrong-dimension or zero vectors raise `malformed_vector`.

## pgvector setup and index lifecycle

Install the optional `pg` peer dependency, use a PostgreSQL server with the `vector` extension available, and ensure the role can use/create the extension or preinstall it:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

```ts
import { createPgVectorMemoryStore } from "@kasitek/memory/pgvector";

const store = createPgVectorMemoryStore({
  connectionString: process.env.MEMORY_DATABASE_URL,
  schema: "memory",
});
await store.migrate(); // base memory migrations + vector extension check + pgvector migrations

await store.registerVectorIndex({
  provider,                    // capabilities are used, no network call here
  fieldPolicyVersion: "fields-v1",
  searchableFields,            // category -> key -> permitted document fields
  now,
});
```

`src/pgvector` adds three schema-scoped tables: `vector_indexes` (build metadata and active/building/retired state), `vector_entries` (live revision embeddings) and `vector_index_jobs` (transactional upsert/delete queue). Vector-only tables are created after the base migration; ordinary `@kasitek/memory/postgres` startup never imports this entry point or checks for the extension.

Lifecycle rules:

- **Writes queue jobs transactionally.** `remember`/`correct` append upsert jobs in the same transaction; corrections also queue a delete for the prior revision. `forget` and expiry fencing remove visible access immediately, enqueue delete jobs and remove current-generation entries. Sweep/erasure purge removes generation vectors and jobs. Vector rows are never authoritative: retrieval joins live heads, revisions and authorization/expiry/erasure checks.
- **Workers reread eligibility before encoding.** `processVectorIndexJobs({ provider, now, limit })` claims due jobs with leases (`indexLeaseMs`, default 60s), rereads current heads/revisions/expiry/erasures, builds document text from registered searchable fields, encodes outside the transaction, then re-locks the head and conditionally installs only if the job still matches the active/building build and live generation/revision. Stale jobs are discarded without publishing hidden revisions. Failures store only a typed failure code and retry with `indexRetryDelayMs * attempts`; retries are idempotent.
- **Builds are isolated by identity.** Provider, model version, dimensions and field policy version produce distinct index identities and active builds. Different dimensions/models coexist in one store and query independently.
- **Rebuilds switch only after parity.** `rebuildVectorIndex()` creates a separate `building` build and queues all live eligible records while the current active build continues serving reads and receiving write jobs. `activateVectorIndex({ buildId, now })` checks expected/indexable live records versus installed entries, rejects missing, stale or pending jobs, then retires the previous active build (clearing its entries/jobs) and activates the replacement. Starting a new rebuild discards an interrupted building build. `listVectorIndexBuilds()` reports state, entry counts and pending jobs.
- **Restore replays erasures first.** `applyErasureJournal()` removes matching `vector_entries` before reads reopen; `verifyRestore()` also checks erased generations have no remaining vectors (`remainingVectors`) and fails until clean. Rebuild or process remaining index jobs only after restore verification.

### Provider evaluation policy

Semantic/hybrid defaults are not changed by adding an index. Before adopting a real provider or changing defaults, compare lexical, semantic and hybrid on the same synthetic fixtures with pinned provider/model versions. Record recall@k, precision@k, no-match false positives, p95 latency, embedding cost and any degraded reads; require improved paraphrase recall with zero unauthorized, stale or forgotten results. The deterministic fixture in `evals/retrieval-paraphrase.json` runs in CI without credentials or a server.

`scripts/embedding-quality.mjs` implements the MEM-38 provider evaluation over that fixture (OpenAI-compatible, Google Gemini, Ollama or deterministic CI mode). It blocks with exit code `2` when provider/model/dimensions, credentials or `MEMORY_TEST_PGVECTOR_URL` are missing, pins provider capabilities in the report, records per-case revision IDs and separately reports failures, degraded reads, embedding cost estimates and failure-mode replays (unavailable provider, revoked permission, delayed index, stale correction, forgotten record). See [`evals/README.md`](../evals/README.md#real-provider-evaluation-runner-mem-38-credentials-pending) for the reproducible commands and predeclared gates.

## Packed example and verification

```sh
pnpm build
MEMORY_TEST_PGVECTOR_URL=postgres://user:pass@localhost:5433/memory \
  node examples/retrieval.mjs --url "$MEMORY_TEST_PGVECTOR_URL"
```

The example uses only public exports (`@kasitek/memory`, `@kasitek/memory/embeddings`, `@kasitek/memory/pgvector`) to migrate, register an index, remember records, process jobs, recall a paraphrase, demonstrate explicit lexical fallback with a failing provider, and forget with semantic hiding. `pnpm pack:verify` runs the packed example when `MEMORY_TEST_PGVECTOR_URL` is set.
