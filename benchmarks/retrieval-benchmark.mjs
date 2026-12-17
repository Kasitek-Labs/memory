#!/usr/bin/env node
/**
 * MEM-28 reproducible memory retrieval benchmark.
 *
 * Reuses the memory repository's versioned synthetic fixture semantics without
 * depending on the Evals repository or a model. It seeds skewed synthetic
 * tenants/subjects at deterministic scales, runs exact/lexical/semantic/hybrid
 * recall (plus a no-memory baseline) under concurrency, and writes a result
 * manifest with cold/warm latency, quality metrics, denominators, failures,
 * token estimates, hardware configuration and representative database plans.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import {
  MemoryRetrievalError,
  createCategoryRegistry,
  createMemoryClient,
  createInMemoryMemoryStore,
  extractDistinctTerms,
  matchedTermCount,
} from "../dist/index.js";
import { createDeterministicEmbeddingProvider } from "../dist/embeddings/index.js";
import { createSqliteMemoryStore } from "../dist/sqlite/index.js";
import { createPostgresMemoryStore } from "../dist/postgres/index.js";
import { createPgVectorMemoryStore } from "../dist/pgvector/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVAL_FIXTURE = JSON.parse(
  readFileSync(path.join(ROOT, "evals", "retrieval-paraphrase.json"), "utf8"),
);
const PACKAGE = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

export const BENCHMARK_FIXTURE_VERSION = `memory-retrieval-benchmark-v1:${EVAL_FIXTURE.version}`;
const NOW = "2026-12-13T09:00:00.000Z";
const SCOPE_BASE = {
  projectId: "benchmark",
  environment: "test",
  namespace: "field",
};
const SEARCHABLE_FIELDS = {
  ...EVAL_FIXTURE.searchableFields,
  "appointment-preferences": {
    ...EVAL_FIXTURE.searchableFields["appointment-preferences"],
    "backup-slot": EVAL_FIXTURE.searchableFields["appointment-preferences"]["preferred-slot"],
  },
};
const SMALL_TENANTS = 24;
const HIGH_VOLUME_TENANT = "tenant-000";
const COMMON_QUERY = "morning";
const RARE_QUERY = "Europe/Paris";
const MISS_QUERY = "unmatched-benchmark-term";
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
const PERIODS = ["morning", "afternoon", "evening"];
const LANGUAGES = ["English", "French", "Spanish"];

export const BENCHMARK_SUITES = {
  smoke: {
    scales: [100],
    concurrency: [1, 2],
    warmupQueries: 2,
    measuredQueriesPerCell: 8,
    repeats: 1,
    timeoutMs: 5_000,
    seed: 20261217,
    poolSize: 4,
    adapters: ["memory", "sqlite", "postgres", "pgvector"],
    modes: ["none", "exact", "lexical", "semantic", "hybrid"],
  },
  baseline: {
    scales: [1_000, 10_000, 100_000],
    concurrency: [1, 16],
    warmupQueries: 100,
    measuredQueriesPerCell: 1_000,
    repeats: 3,
    timeoutMs: 30_000,
    seed: 20261217,
    poolSize: 4,
    adapters: ["memory", "sqlite", "postgres", "pgvector"],
    modes: ["none", "exact", "lexical", "semantic", "hybrid"],
  },
};

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function hashSeed(text) {
  return createHash("sha256").update(text).digest().readUInt32LE(0);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function round(value, digits = 4) {
  return Number(value.toFixed(digits));
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function summarizeLatencies(values) {
  if (values.length === 0) {
    return {
      samples: 0,
      min: null,
      p50: null,
      p95: null,
      p99: null,
      max: null,
      mean: null,
    };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    samples: sorted.length,
    min: round(sorted[0]),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  };
}

function createBenchmarkRegistry() {
  const registry = createCategoryRegistry();
  registry.registerSchema({
    id: "slot-v1",
    type: "object",
    fields: {
      weekday: {
        type: "enum",
        values: [
          "monday",
          "tuesday",
          "wednesday",
          "thursday",
          "friday",
          "saturday",
          "sunday",
        ],
      },
      period: { type: "enum", values: ["morning", "afternoon", "evening"] },
      timeZone: { type: "timeZone" },
    },
  });
  registry.registerSchema({
    id: "language-v1",
    type: "object",
    fields: { language: { type: "string", minLength: 1, maxLength: 64 } },
  });
  registry.registerCategory({
    id: "appointment-preferences",
    version: 1,
    subjects: ["customer"],
    mode: "explicit",
    keys: {
      "preferred-slot": { schema: "slot-v1", cardinality: "single" },
      "backup-slot": { schema: "slot-v1", cardinality: "single" },
    },
    retentionDays: 3650,
    recall: { maxEntries: 10, maxTokens: 2048 },
  });
  registry.registerCategory({
    id: "communication-preferences",
    version: 1,
    subjects: ["customer"],
    mode: "explicit",
    keys: { "preferred-language": { schema: "language-v1", cardinality: "single" } },
    retentionDays: 3650,
    recall: { maxEntries: 10, maxTokens: 2048 },
  });
  return registry;
}

function benchmarkProvider() {
  return createDeterministicEmbeddingProvider({
    dimensions: EVAL_FIXTURE.provider.dimensions,
    model: EVAL_FIXTURE.provider.model,
    modelVersion: EVAL_FIXTURE.provider.modelVersion,
    concepts: EVAL_FIXTURE.provider.concepts,
  });
}

function benchmarkAuthorizer() {
  return {
    authorize(request) {
      return {
        operation: request.operation,
        scope: request.identity.scope,
        actor: request.identity.actor,
        subject: request.identity.subject,
        ...(request.identity.agentId ? { agentId: request.identity.agentId } : {}),
        categories: [
          { categoryId: "appointment-preferences", version: 1, sourceVisible: false },
          { categoryId: "communication-preferences", version: 1, sourceVisible: false },
        ],
      };
    },
  };
}

function benchmarkScope(tenantId) {
  return { tenantId, ...SCOPE_BASE };
}

function pickTenantId(rng) {
  if (rng() < 0.5) return HIGH_VOLUME_TENANT;
  const index = 1 + Math.floor(rng() * SMALL_TENANTS);
  return `tenant-${String(index).padStart(3, "0")}`;
}

function randomSlot(rng) {
  const zoneDraw = rng();
  const timeZone =
    zoneDraw < 0.8
      ? "UTC"
      : zoneDraw < 0.98
        ? "Africa/Johannesburg"
        : "Europe/Paris";
  return {
    weekday: WEEKDAYS[Math.floor(rng() * WEEKDAYS.length)],
    period: PERIODS[Math.floor(rng() * PERIODS.length)],
    timeZone,
  };
}

function randomLanguage(rng) {
  const draw = rng();
  return {
    language: LANGUAGES[draw < 0.7 ? 0 : draw < 0.9 ? 1 : 2],
  };
}

/**
 * Generates the skewed synthetic dataset for one scale. The same seed and
 * scale always produce the same records, subjects, tenants and digest.
 */
export function generateBenchmarkDataset(seed, scale) {
  if (!Number.isSafeInteger(scale) || scale < 1) {
    throw new Error("scale must be a positive integer");
  }
  const rng = mulberry32(hashSeed(`${seed}:dataset:${scale}`));
  const records = [];
  const subjects = [];
  const tenants = new Map();
  let subjectIndex = 0;
  while (records.length < scale) {
    const tenantId = pickTenantId(rng);
    const subjectId = `subject-${String(subjectIndex).padStart(6, "0")}`;
    subjectIndex += 1;
    const remaining = scale - records.length;
    const keys = ["preferred-slot"];
    if (remaining > 1 && rng() < 0.35) keys.push("backup-slot");
    if (remaining > keys.length && rng() < 0.3) keys.push("preferred-language");
    while (keys.length > remaining) keys.pop();
    const subject = {
      id: subjectId,
      tenantId,
      scope: benchmarkScope(tenantId),
      records: [],
    };
    for (const key of keys) {
      const categoryId =
        key === "preferred-language"
          ? "communication-preferences"
          : "appointment-preferences";
      const value =
        categoryId === "communication-preferences"
          ? randomLanguage(rng)
          : randomSlot(rng);
      const logicalKey = `${categoryId}/${key}`;
      const record = {
        id: `${subjectId}:${logicalKey}`,
        logicalKey,
        subjectId,
        tenantId,
        scope: subject.scope,
        subject: { type: "customer", id: subjectId },
        categoryId,
        categoryVersion: 1,
        key,
        value,
      };
      records.push(record);
      subject.records.push(record);
    }
    subjects.push(subject);
    const tenant = tenants.get(tenantId) ?? { id: tenantId, recordCount: 0, subjects: [] };
    tenant.recordCount += subject.records.length;
    tenant.subjects.push(subject);
    tenants.set(tenantId, tenant);
  }
  const tenantList = [...tenants.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  return {
    seed,
    scale,
    records,
    subjects,
    tenants: tenantList,
    digest: sha256(JSON.stringify(records)),
  };
}

function expectedKeysForText(subject, text) {
  const terms = extractDistinctTerms(text);
  const expected = [];
  for (const record of subject.records) {
    const fields = SEARCHABLE_FIELDS[record.categoryId]?.[record.key] ?? [];
    if (matchedTermCount(record.value, fields, terms) > 0) {
      expected.push(record.logicalKey);
    }
  }
  return expected.sort();
}

/**
 * Generates the deterministic exact/common-lexical/rare-lexical/miss query
 * mix and expected visible logical keys from the dataset metadata.
 */
export function generateBenchmarkQueries(dataset, seed, queryCount) {
  if (!Number.isSafeInteger(queryCount) || queryCount < 1) {
    throw new Error("queryCount must be a positive integer");
  }
  const rng = mulberry32(hashSeed(`${seed}:queries:${dataset.scale}:${queryCount}`));
  const tenants = dataset.tenants;
  const pickWeightedSubject = () => {
    let draw = rng() * dataset.scale;
    let tenant = tenants[tenants.length - 1];
    for (const candidate of tenants) {
      if (draw < candidate.recordCount) {
        tenant = candidate;
        break;
      }
      draw -= candidate.recordCount;
    }
    return tenant.subjects[Math.floor(rng() * tenant.subjects.length)];
  };
  const commonSubjects = dataset.subjects.filter(
    (subject) => expectedKeysForText(subject, COMMON_QUERY).length > 0,
  );
  const rareSubjects = dataset.subjects.filter(
    (subject) => expectedKeysForText(subject, RARE_QUERY).length > 0,
  );
  const pickPooledSubject = (pool) =>
    pool.length > 0 ? pool[Math.floor(rng() * pool.length)] : pickWeightedSubject();
  const kinds = ["exact", "common", "rare", "miss"];
  const queries = [];
  for (let index = 0; index < queryCount; index += 1) {
    const kind = kinds[index % kinds.length];
    let subject;
    let text;
    let keys;
    let expectedKeys;
    if (kind === "exact") {
      subject = pickWeightedSubject();
      keys = [{ categoryId: "appointment-preferences", key: "preferred-slot" }];
      expectedKeys = ["appointment-preferences/preferred-slot"];
    } else if (kind === "common") {
      subject = pickPooledSubject(commonSubjects);
      text = COMMON_QUERY;
      expectedKeys = expectedKeysForText(subject, text);
    } else if (kind === "rare") {
      subject = pickPooledSubject(rareSubjects);
      text = RARE_QUERY;
      expectedKeys = expectedKeysForText(subject, text);
    } else {
      subject = pickWeightedSubject();
      text = MISS_QUERY;
      expectedKeys = [];
    }
    queries.push({
      id: `query-${String(index).padStart(4, "0")}`,
      kind,
      scope: subject.scope,
      subject: { type: "customer", id: subject.id },
      ...(text !== undefined ? { text } : {}),
      ...(keys !== undefined ? { keys } : {}),
      expectedKeys,
    });
  }
  const kindCounts = {};
  for (const query of queries) {
    kindCounts[query.kind] = (kindCounts[query.kind] ?? 0) + 1;
  }
  return {
    seed,
    queryCount,
    queries,
    kindCounts,
    emptyExpectedQueries: queries.filter((query) => query.expectedKeys.length === 0).length,
    expectedSetsDigest: sha256(
      JSON.stringify(
        queries.map((query) => ({
          id: query.id,
          kind: query.kind,
          scope: query.scope,
          subject: query.subject,
          text: query.text ?? null,
          keys: query.keys ?? null,
          expectedKeys: query.expectedKeys,
        })),
      ),
    ),
  };
}

function recordAuthorized(record) {
  return {
    operation: "remember",
    scope: record.scope,
    actor: { kind: "service", id: "benchmark-seeder" },
    subject: record.subject,
    agentId: "benchmark",
    categories: [
      { categoryId: "appointment-preferences", version: 1, sourceVisible: false },
      { categoryId: "communication-preferences", version: 1, sourceVisible: false },
    ],
  };
}

function storeOptionsFor(adapter, options) {
  if (adapter === "memory") {
    return { store: createInMemoryMemoryStore(), cleanup: async () => {} };
  }
  if (adapter === "sqlite") {
    const directory = mkdtempSync(path.join(os.tmpdir(), "kasitek-memory-benchmark-"));
    const databasePath = path.join(directory, "benchmark.sqlite");
    const store = createSqliteMemoryStore({
      databasePath,
      digestKey: "benchmark-digest-key",
    });
    return {
      store,
      databasePath,
      cleanup: async () => {
        await store.close().catch(() => undefined);
        rmSync(directory, { recursive: true, force: true });
      },
    };
  }
  if (!["postgres", "pgvector"].includes(adapter)) {
    throw new Error(`Unsupported benchmark adapter: ${adapter}`);
  }
  const url = adapter === "postgres" ? process.env.MEMORY_TEST_POSTGRES_URL : process.env.MEMORY_TEST_PGVECTOR_URL;
  if (!url) {
    return {
      store: undefined,
      skippedReason:
        adapter === "postgres"
          ? "MEMORY_TEST_POSTGRES_URL not set"
          : "MEMORY_TEST_PGVECTOR_URL not set",
    };
  }
  const schema = `mem_bench_${adapter}_${randomBytes(6).toString("hex")}`;
  const common = {
    connectionString: url,
    schema,
    autoMigrate: true,
    maxPoolSize: options.poolSize,
    connectionTimeoutMillis: 10_000,
  };
  const store =
    adapter === "postgres"
      ? createPostgresMemoryStore(common)
      : createPgVectorMemoryStore(common);
  return {
    store,
    url,
    schema,
    cleanup: async () => {
      await store.close().catch(() => undefined);
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } catch {
        // Best-effort synthetic benchmark cleanup.
      } finally {
        await pool.end().catch(() => undefined);
      }
    },
  };
}

async function seedStore({ adapter, store, dataset, provider, scale }) {
  await store.migrate?.();
  if (adapter === "pgvector") {
    await store.registerVectorIndex({
      provider,
      fieldPolicyVersion: EVAL_FIXTURE.fieldPolicyVersion,
      searchableFields: SEARCHABLE_FIELDS,
      now: NOW,
    });
  }
  for (const record of dataset.records) {
    await store.remember({
      authorized: recordAuthorized(record),
      now: NOW,
      categoryId: record.categoryId,
      categoryVersion: 1,
      key: record.key,
      value: record.value,
      source: { type: "benchmark-event", id: `evt:${dataset.seed}:${scale}:${record.id}` },
      retentionDays: 3650,
      operationId: `seed:${dataset.seed}:${scale}:${record.id}`,
    });
  }
  if (adapter === "pgvector") {
    let remaining = dataset.records.length;
    while (remaining > 0) {
      const report = await store.processVectorIndexJobs({
        provider,
        now: NOW,
        limit: 1000,
      });
      if (report.processed === 0) break;
      if (report.failed > 0) {
        throw new Error(`pgvector benchmark seeding failed ${report.failed} job(s)`);
      }
      remaining -= report.completed;
    }
  }
}

function clientForQuery(store, registry, provider, query, cache) {
  const cacheKey = `${query.scope.tenantId}|${query.scope.projectId}|${query.scope.environment}|${query.scope.namespace}|${query.subject.type}|${query.subject.id}`;
  let client = cache.get(cacheKey);
  if (!client) {
    client = createMemoryClient({
      store,
      clock: { now: () => new Date(NOW) },
      categories: registry,
      authorizer: benchmarkAuthorizer(),
      identity: {
        scope: query.scope,
        actor: { kind: "service", id: "benchmark-query" },
        subject: query.subject,
        agentId: "benchmark",
      },
      retrieval: {
        provider,
        fieldPolicyVersion: EVAL_FIXTURE.fieldPolicyVersion,
        minSimilarity: EVAL_FIXTURE.minSimilarity,
      },
      limits: { maxEntries: 10, maxTokens: 2048, candidateWindow: 200 },
    });
    cache.set(cacheKey, client);
  }
  return client;
}

async function executeRecall(client, query, mode, timeoutMs) {
  const started = performance.now();
  let timer;
  let timedOut = false;
  const recallQuery = {
    mode,
    limit: 10,
    ...(query.keys !== undefined ? { keys: query.keys } : {}),
    ...(query.text !== undefined ? { text: query.text } : {}),
  };
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("benchmark_timeout"));
      }, timeoutMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        timer.unref();
      }
    });
    const page = await Promise.race([client.recall(recallQuery), timeoutPromise]);
    return {
      durationMs: performance.now() - started,
      returnedKeys: page.items.map((item) => `${item.category}/${item.key}`),
      estimatedTokens: page.estimatedTokens,
      failed: false,
      timedOut: false,
    };
  } catch (error) {
    return {
      durationMs: performance.now() - started,
      returnedKeys: [],
      estimatedTokens: 0,
      failed: true,
      timedOut,
      error: timedOut
        ? "timeout"
        : error instanceof MemoryRetrievalError
          ? error.reason
          : "error",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

function gradeAttempts(attempts) {
  let totalExpected = 0;
  let totalReturned = 0;
  let totalCorrect = 0;
  let emptyExpectedAttempts = 0;
  let emptyExpectedFalsePositives = 0;
  let failedQueries = 0;
  let timedOutQueries = 0;
  let duplicateReturnedKeys = 0;
  for (const attempt of attempts) {
    const expected = new Set(attempt.query.expectedKeys);
    const returned = attempt.result.returnedKeys;
    const uniqueReturned = new Set(returned);
    let correct = 0;
    for (const key of uniqueReturned) {
      if (expected.has(key)) correct += 1;
    }
    totalExpected += attempt.query.expectedKeys.length;
    totalReturned += returned.length;
    totalCorrect += correct;
    duplicateReturnedKeys += returned.length - uniqueReturned.size;
    if (expected.size === 0) {
      emptyExpectedAttempts += 1;
      if (returned.length > 0) emptyExpectedFalsePositives += 1;
    }
    if (attempt.result.failed) {
      failedQueries += 1;
      if (attempt.result.timedOut) timedOutQueries += 1;
    }
  }
  return {
    quality: {
      microPrecision: totalReturned === 0 ? null : round(totalCorrect / totalReturned),
      microRecall: totalExpected === 0 ? null : round(totalCorrect / totalExpected),
      emptyExpectedAttempts,
      emptyExpectedFalsePositives,
      emptyExpectedFalsePositiveRate:
        emptyExpectedAttempts === 0
          ? null
          : round(emptyExpectedFalsePositives / emptyExpectedAttempts),
    },
    denominators: {
      measuredAttempts: attempts.length,
      successfulAttempts: attempts.length - failedQueries,
      failedQueries,
      timedOutQueries,
      expectedItems: totalExpected,
      returnedItems: totalReturned,
      correctItems: totalCorrect,
      emptyExpectedAttempts,
      duplicateReturnedKeys,
    },
  };
}

function buildFailures(cell, attempts, phase) {
  return attempts
    .filter((attempt) => attempt.result.failed)
    .map((attempt) => ({
      adapter: cell.adapter,
      scale: cell.scale,
      mode: cell.mode,
      concurrency: cell.concurrency,
      phase,
      queryId: attempt.query.id,
      queryKind: attempt.query.kind,
      error: attempt.result.error ?? "error",
      timeout: attempt.result.timedOut === true,
    }));
}

async function measureCell({
  store,
  registry,
  provider,
  dataset,
  querySet,
  adapter,
  scale,
  mode,
  concurrency,
  warmupQueries,
  measuredQueriesPerCell,
  repeats,
  timeoutMs,
}) {
  const queries = querySet.queries;
  const coldLatencies = [];
  const warmLatencies = [];
  const warmAttempts = [];
  const coldAttempts = [];
  let warmupFailures = 0;
  let warmupTimeouts = 0;
  const clientCache = new Map();
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    clientCache.clear();
    const coldQuery = queries[0];
    const coldResult = await executeRecall(
      clientForQuery(store, registry, provider, coldQuery, clientCache),
      coldQuery,
      mode,
      timeoutMs,
    );
    coldLatencies.push(coldResult.durationMs);
    coldAttempts.push({ query: coldQuery, result: coldResult });

    const warmupTasks = Array.from({ length: warmupQueries }, (_, index) => async () => {
      const query = queries[index % queries.length];
      const result = await executeRecall(
        clientForQuery(store, registry, provider, query, clientCache),
        query,
        mode,
        timeoutMs,
      );
      if (result.failed) {
        warmupFailures += 1;
        if (result.timedOut) warmupTimeouts += 1;
      }
    });
    await runPool(warmupTasks, concurrency);

    const measuredTasks = Array.from({ length: measuredQueriesPerCell }, (_, index) => async () => {
      const query = queries[index % queries.length];
      const result = await executeRecall(
        clientForQuery(store, registry, provider, query, clientCache),
        query,
        mode,
        timeoutMs,
      );
      return { query, result };
    });
    const measuredResults = await runPool(measuredTasks, concurrency);
    for (const attempt of measuredResults) {
      warmLatencies.push(attempt.result.durationMs);
      warmAttempts.push(attempt);
    }
  }
  const graded = gradeAttempts(warmAttempts);
  const estimatedTokens = warmAttempts.map((attempt) => attempt.result.estimatedTokens);
  const failures = buildFailures(
    { adapter, scale, mode, concurrency },
    warmAttempts,
    "warm",
  );
  const coldFailures = buildFailures(
    { adapter, scale, mode, concurrency },
    coldAttempts,
    "cold",
  );
  for (const failure of coldFailures) failures.push(failure);
  return {
    adapter,
    scale,
    mode,
    concurrency,
    supported: true,
    cold: {
      samples: coldLatencies.length,
      failures: coldAttempts.filter((attempt) => attempt.result.failed).length,
      timeouts: coldAttempts.filter((attempt) => attempt.result.timedOut).length,
      latencyMs: summarizeLatencies(coldLatencies),
    },
    warm: {
      warmupQueries,
      measuredQueries: measuredQueriesPerCell,
      repeats,
      samples: warmLatencies.length,
      failures: graded.denominators.failedQueries,
      timeouts: graded.denominators.timedOutQueries,
      warmupFailures,
      warmupTimeouts,
      latencyMs: summarizeLatencies(warmLatencies),
    },
    quality: graded.quality,
    denominators: graded.denominators,
    tokens: {
      totalEstimatedMemoryTokens: estimatedTokens.reduce((sum, value) => sum + value, 0),
      meanEstimatedMemoryTokensPerQuery:
        estimatedTokens.length === 0
          ? null
          : round(
              estimatedTokens.reduce((sum, value) => sum + value, 0) /
                estimatedTokens.length,
            ),
      maxEstimatedMemoryTokens:
        estimatedTokens.length === 0 ? null : Math.max(...estimatedTokens),
      queryChars: warmAttempts.reduce(
        (sum, attempt) => sum + (attempt.query.text?.length ?? 0),
        0,
      ),
    },
    failures,
  };
}

function noMemoryCell({ scale, concurrency, querySet, measuredQueriesPerCell, repeats }) {
  const attempts = [];
  const queryCount = measuredQueriesPerCell * repeats;
  for (let index = 0; index < queryCount; index += 1) {
    const query = querySet.queries[index % querySet.queries.length];
    attempts.push({
      query,
      result: {
        durationMs: 0,
        returnedKeys: [],
        estimatedTokens: 0,
        failed: false,
        timedOut: false,
      },
    });
  }
  const graded = gradeAttempts(attempts);
  return {
    adapter: "none",
    scale,
    mode: "none",
    concurrency,
    supported: true,
    note: "no-memory baseline; latency is not applicable",
    cold: {
      samples: 0,
      failures: 0,
      timeouts: 0,
      latencyMs: summarizeLatencies([]),
    },
    warm: {
      warmupQueries: 0,
      measuredQueries: measuredQueriesPerCell,
      repeats,
      samples: queryCount,
      failures: 0,
      timeouts: 0,
      warmupFailures: 0,
      warmupTimeouts: 0,
      latencyMs: summarizeLatencies([]),
    },
    quality: graded.quality,
    denominators: graded.denominators,
    tokens: {
      totalEstimatedMemoryTokens: 0,
      meanEstimatedMemoryTokensPerQuery: 0,
      maxEstimatedMemoryTokens: 0,
      queryChars: 0,
    },
    failures: [],
  };
}

async function capturePlans({ adapter, storeOptions, dataset, querySet, scale, poolSize }) {
  const plans = [];
  if (adapter === "memory") {
    plans.push({
      adapter,
      scale,
      name: "in-memory",
      sql: null,
      plan: "not applicable (in-memory reference adapter)",
    });
    return plans;
  }
  if (adapter === "sqlite") {
    const db = new DatabaseSync(storeOptions.databasePath);
    try {
      const lexicalSql =
        "SELECT h.record_id, h.category, h.key, r.value_json FROM heads h JOIN revisions r ON r.partition_id = h.partition_id AND r.record_id = h.record_id AND r.generation = h.generation AND r.revision = h.revision JOIN partitions p ON p.partition_id = h.partition_id WHERE p.store_id = 'default' AND h.state = 'active' ORDER BY r.recorded_at DESC, h.record_id DESC LIMIT 10";
      const exactSql =
        "SELECT h.record_id, r.value_json FROM heads h JOIN revisions r ON r.partition_id = h.partition_id AND r.record_id = h.record_id AND r.generation = h.generation AND r.revision = h.revision JOIN partitions p ON p.partition_id = h.partition_id WHERE p.store_id = 'default' AND h.state = 'active' AND h.category = 'appointment-preferences' AND h.key = 'preferred-slot' LIMIT 10";
      plans.push({
        adapter,
        scale,
        name: "lexical-candidates",
        sql: lexicalSql,
        plan: db.prepare(`EXPLAIN QUERY PLAN ${lexicalSql}`).all(),
      });
      plans.push({
        adapter,
        scale,
        name: "exact-key",
        sql: exactSql,
        plan: db.prepare(`EXPLAIN QUERY PLAN ${exactSql}`).all(),
      });
    } finally {
      db.close();
    }
    return plans;
  }
  const pool = new pg.Pool({
    connectionString: storeOptions.url,
    max: 1,
  });
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${storeOptions.schema}", public`);
    const version = await client.query("SHOW server_version");
    const databaseVersions = { adapter, serverVersion: version.rows[0]?.server_version ?? "unknown" };
    const lexicalSql = `SELECT h.partition_id, h.record_id, h.category, h.key, r.value_json
      FROM heads h
      JOIN revisions r ON r.partition_id = h.partition_id AND r.record_id = h.record_id AND r.generation = h.generation AND r.revision = h.revision
      JOIN partitions p ON p.partition_id = h.partition_id
      WHERE p.store_id = 'default' AND h.state = 'active' AND r.expires_at > $1
      ORDER BY r.recorded_at DESC, h.record_id ASC LIMIT $2`;
    const lexicalPlan = await client.query(
      `EXPLAIN (FORMAT JSON) ${lexicalSql}`,
      [NOW, 10],
    );
    plans.push({
      adapter,
      scale,
      name: "lexical-candidates",
      sql: lexicalSql,
      plan: lexicalPlan.rows[0]?.["QUERY PLAN"] ?? lexicalPlan.rows,
    });
    const exactSql = `SELECT h.record_id, r.value_json
      FROM heads h
      JOIN revisions r ON r.partition_id = h.partition_id AND r.record_id = h.record_id AND r.generation = h.generation AND r.revision = h.revision
      JOIN partitions p ON p.partition_id = h.partition_id
      WHERE p.store_id = 'default' AND h.state = 'active' AND h.category = $1 AND h.key = $2 LIMIT $3`;
    const exactPlan = await client.query(
      `EXPLAIN (FORMAT JSON) ${exactSql}`,
      ["appointment-preferences", "preferred-slot", 10],
    );
    plans.push({
      adapter,
      scale,
      name: "exact-key",
      sql: exactSql,
      plan: exactPlan.rows[0]?.["QUERY PLAN"] ?? exactPlan.rows,
    });
    if (adapter === "pgvector") {
      const build = await client.query(
        "SELECT build_id FROM vector_indexes WHERE state = 'active' LIMIT 1",
      );
      if (build.rows[0]) {
        const query = querySet.queries[0];
        const vector = `[${Array.from(
          { length: EVAL_FIXTURE.provider.dimensions },
          (_, index) => (index === 0 ? "1" : "0"),
        ).join(",")}]`;
        const semanticSql = `WITH scoped AS MATERIALIZED (
          SELECT e.partition_id, e.record_id, e.generation, e.revision, e.embedding
          FROM vector_entries e WHERE e.build_id = $1
        )
        SELECT p.partition_id, p.store_id, h.category, h.key, h.record_id, h.category_version,
               h.generation, h.revision, r.value_json, r.recorded_at, r.expires_at,
               1 - (s.embedding <=> $2::vector) AS similarity
        FROM scoped s
        JOIN partitions p ON p.partition_id = s.partition_id
        JOIN heads h ON h.partition_id = s.partition_id AND h.record_id = s.record_id
          AND h.generation = s.generation AND h.revision = s.revision AND h.state = 'active'
        JOIN revisions r ON r.partition_id = h.partition_id AND r.record_id = h.record_id
          AND r.generation = h.generation AND r.revision = h.revision
        WHERE p.store_id = 'default'
          AND p.tenant_id = $3 AND p.subject_type = $4 AND p.subject_id = $5
          AND r.expires_at > $6 AND (r.valid_to IS NULL OR r.valid_to > $6)
          AND ((h.category = $7 AND r.category_version = $8) OR (h.category = $9 AND r.category_version = $10))
          AND 1 - (s.embedding <=> $2::vector) >= $11
        ORDER BY similarity DESC, r.recorded_at DESC, s.record_id ASC LIMIT $12`;
        const semanticPlan = await client.query(
          `EXPLAIN (FORMAT JSON) ${semanticSql}`,
          [
            build.rows[0].build_id,
            vector,
            query.scope.tenantId,
            query.subject.type,
            query.subject.id,
            NOW,
            "appointment-preferences",
            1,
            "communication-preferences",
            1,
            EVAL_FIXTURE.minSimilarity,
            10,
          ],
        );
        plans.push({
          adapter,
          scale,
          name: "semantic-candidates",
          sql: semanticSql,
          plan: semanticPlan.rows[0]?.["QUERY PLAN"] ?? semanticPlan.rows,
        });
      }
    }
    return { plans, databaseVersion: databaseVersions };
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

function gitValue(args, fallback = "unknown") {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim() || fallback;
  } catch {
    return fallback;
  }
}

export function hardwareConfiguration() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    gitRevision: gitValue(["rev-parse", "HEAD"]),
    gitDirty:
      gitValue(["status", "--porcelain", "--untracked-files=no"], "") !== "",
    packageVersion: PACKAGE.version,
  };
}

export function resolveBenchmarkConfig(suiteName = "smoke", overrides = {}) {
  const base = BENCHMARK_SUITES[suiteName];
  if (!base) throw new Error(`Unknown benchmark suite: ${suiteName}`);
  const numberList = (value, fallback) =>
    value !== undefined ? value : fallback;
  const config = {
    suite: suiteName,
    seed: overrides.seed ?? base.seed,
    scales: numberList(overrides.scales, base.scales),
    concurrency: numberList(overrides.concurrency, base.concurrency),
    warmupQueries: overrides.warmupQueries ?? base.warmupQueries,
    measuredQueriesPerCell:
      overrides.measuredQueriesPerCell ?? base.measuredQueriesPerCell,
    repeats: overrides.repeats ?? base.repeats,
    timeoutMs: overrides.timeoutMs ?? base.timeoutMs,
    poolSize: overrides.poolSize ?? base.poolSize,
    adapters: overrides.adapters ?? base.adapters,
    modes: overrides.modes ?? base.modes,
  };
  for (const [label, values] of [
    ["scales", config.scales],
    ["concurrency", config.concurrency],
  ]) {
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.some((value) => !Number.isSafeInteger(value) || value < 1)
    ) {
      throw new Error(`${label} must be positive integers`);
    }
  }
  for (const [label, value, minimum] of [
    ["warmupQueries", config.warmupQueries, 0],
    ["measuredQueriesPerCell", config.measuredQueriesPerCell, 1],
    ["repeats", config.repeats, 1],
    ["timeoutMs", config.timeoutMs, 1],
    ["poolSize", config.poolSize, 1],
    ["seed", config.seed, 0],
  ]) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`${label} must be an integer >= ${minimum}`);
    }
  }
  for (const adapter of config.adapters) {
    if (!["memory", "sqlite", "postgres", "pgvector"].includes(adapter)) {
      throw new Error(`Unsupported adapter: ${adapter}`);
    }
  }
  for (const mode of config.modes) {
    if (!["none", "exact", "lexical", "semantic", "hybrid"].includes(mode)) {
      throw new Error(`Unsupported mode: ${mode}`);
    }
  }
  return config;
}

export async function runBenchmark(config) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const provider = benchmarkProvider();
  const registry = createBenchmarkRegistry();
  const results = [];
  const plans = [];
  const datasets = [];
  const skippedAdapters = [];
  const databaseVersions = [];
  const failures = [];

  for (const scale of config.scales) {
    const dataset = generateBenchmarkDataset(config.seed, scale);
    const querySet = generateBenchmarkQueries(dataset, config.seed, config.measuredQueriesPerCell);
    datasets.push({
      scale,
      seed: config.seed,
      recordCount: dataset.records.length,
      subjectCount: dataset.subjects.length,
      tenantCount: dataset.tenants.length,
      highVolumeTenantRecords:
        dataset.tenants.find((tenant) => tenant.id === HIGH_VOLUME_TENANT)?.recordCount ?? 0,
      smallTenantCount: dataset.tenants.filter((tenant) => tenant.id !== HIGH_VOLUME_TENANT).length,
      datasetDigest: dataset.digest,
      queryCount: querySet.queryCount,
      kindCounts: querySet.kindCounts,
      emptyExpectedQueries: querySet.emptyExpectedQueries,
      expectedSetsDigest: querySet.expectedSetsDigest,
      queries: config.includeQueries === false ? undefined : querySet.queries,
    });

    for (const concurrency of config.concurrency) {
      if (config.modes.includes("none")) {
        results.push(
          noMemoryCell({
            scale,
            concurrency,
            querySet,
            measuredQueriesPerCell: config.measuredQueriesPerCell,
            repeats: config.repeats,
          }),
        );
      }
    }

    for (const adapter of config.adapters) {
      if (adapter === "postgres" && !process.env.MEMORY_TEST_POSTGRES_URL) {
        if (!skippedAdapters.some((entry) => entry.adapter === adapter)) {
          skippedAdapters.push({ adapter, reason: "MEMORY_TEST_POSTGRES_URL not set" });
        }
        continue;
      }
      if (adapter === "pgvector" && !process.env.MEMORY_TEST_PGVECTOR_URL) {
        if (!skippedAdapters.some((entry) => entry.adapter === adapter)) {
          skippedAdapters.push({ adapter, reason: "MEMORY_TEST_PGVECTOR_URL not set" });
        }
        continue;
      }
      const storeOptions = storeOptionsFor(adapter, config);
      if (!storeOptions.store) {
        skippedAdapters.push({
          adapter,
          reason: storeOptions.skippedReason ?? "adapter unavailable",
        });
        continue;
      }
      try {
        await seedStore({
          adapter,
          store: storeOptions.store,
          dataset,
          provider,
          scale,
        });
        const planResult = await capturePlans({
          adapter,
          storeOptions,
          dataset,
          querySet,
          scale,
          poolSize: config.poolSize,
        });
        if (Array.isArray(planResult)) {
          plans.push(...planResult);
        } else {
          plans.push(...planResult.plans);
          databaseVersions.push(planResult.databaseVersion);
        }
        for (const mode of config.modes) {
          if (mode === "none") continue;
          const supported =
            adapter === "pgvector" || !["semantic", "hybrid"].includes(mode);
          for (const concurrency of config.concurrency) {
            if (!supported) {
              results.push({
                adapter,
                scale,
                mode,
                concurrency,
                supported: false,
                reason:
                  "adapter does not implement semantic candidates; use @kasitek/memory/pgvector",
                cold: {
                  samples: 0,
                  failures: 0,
                  timeouts: 0,
                  latencyMs: summarizeLatencies([]),
                },
                warm: {
                  warmupQueries: 0,
                  measuredQueries: 0,
                  repeats: 0,
                  samples: 0,
                  failures: 0,
                  timeouts: 0,
                  warmupFailures: 0,
                  warmupTimeouts: 0,
                  latencyMs: summarizeLatencies([]),
                },
                quality: {
                  microPrecision: null,
                  microRecall: null,
                  emptyExpectedAttempts: 0,
                  emptyExpectedFalsePositives: 0,
                  emptyExpectedFalsePositiveRate: null,
                },
                denominators: {
                  measuredAttempts: 0,
                  successfulAttempts: 0,
                  failedQueries: 0,
                  timedOutQueries: 0,
                  expectedItems: 0,
                  returnedItems: 0,
                  correctItems: 0,
                  emptyExpectedAttempts: 0,
                  duplicateReturnedKeys: 0,
                },
                tokens: {
                  totalEstimatedMemoryTokens: 0,
                  meanEstimatedMemoryTokensPerQuery: null,
                  maxEstimatedMemoryTokens: null,
                  queryChars: 0,
                },
                failures: [],
              });
              continue;
            }
            const cell = await measureCell({
              store: storeOptions.store,
              registry,
              provider,
              dataset,
              querySet,
              adapter,
              scale,
              mode,
              concurrency,
              warmupQueries: config.warmupQueries,
              measuredQueriesPerCell: config.measuredQueriesPerCell,
              repeats: config.repeats,
              timeoutMs: config.timeoutMs,
            });
            results.push(cell);
            failures.push(...cell.failures);
          }
        }
      } finally {
        await storeOptions.cleanup();
      }
    }
  }

  const supportedCells = results.filter((cell) => cell.supported);
  const unsupportedCells = results.filter((cell) => !cell.supported);
  const manifest = {
    schemaVersion: "1.0",
    kind: "memory-retrieval-benchmark",
    fixtureVersion: BENCHMARK_FIXTURE_VERSION,
    generatedAt: startedAt,
    suite: config.suite,
    seed: config.seed,
    config: {
      scales: config.scales,
      concurrency: config.concurrency,
      warmupQueries: config.warmupQueries,
      measuredQueriesPerCell: config.measuredQueriesPerCell,
      repeats: config.repeats,
      timeoutMs: config.timeoutMs,
      poolSize: config.poolSize,
      adapters: config.adapters,
      modes: config.modes,
      durationMs: round(performance.now() - started),
    },
    fixtureSemantics: {
      version: EVAL_FIXTURE.version,
      provider: EVAL_FIXTURE.provider,
      fieldPolicyVersion: EVAL_FIXTURE.fieldPolicyVersion,
      minSimilarity: EVAL_FIXTURE.minSimilarity,
      searchableFields: SEARCHABLE_FIELDS,
      seedGenerator: "mulberry32(sha256(seed:dataset:scale))",
      queryGenerator: "mulberry32(sha256(seed:queries:scale:count))",
    },
    environment: {
      ...hardwareConfiguration(),
      databaseVersions,
    },
    datasets,
    plans,
    results,
    skippedAdapters,
    failures,
    summary: {
      totalCells: results.length,
      supportedCells: supportedCells.length,
      unsupportedCells: unsupportedCells.length,
      failedQueries: failures.length,
      totalMeasuredAttempts: supportedCells.reduce(
        (sum, cell) => sum + cell.denominators.measuredAttempts,
        0,
      ),
      emptyExpectedAttempts: supportedCells.reduce(
        (sum, cell) => sum + cell.quality.emptyExpectedAttempts,
        0,
      ),
      emptyExpectedFalsePositives: supportedCells.reduce(
        (sum, cell) => sum + cell.quality.emptyExpectedFalsePositives,
        0,
      ),
    },
  };
  return manifest;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[index];
    };
    const intList = () => value().split(",").map((item) => Number.parseInt(item.trim(), 10));
    const stringList = () => value().split(",").map((item) => item.trim()).filter(Boolean);
    if (arg === "--suite") options.suite = value();
    else if (arg === "--seed") options.seed = Number.parseInt(value(), 10);
    else if (arg === "--scale" || arg === "--scales") options.scales = intList();
    else if (arg === "--concurrency") options.concurrency = intList();
    else if (arg === "--warmup") options.warmupQueries = Number.parseInt(value(), 10);
    else if (arg === "--queries") options.measuredQueriesPerCell = Number.parseInt(value(), 10);
    else if (arg === "--repeats") options.repeats = Number.parseInt(value(), 10);
    else if (arg === "--timeout-ms") options.timeoutMs = Number.parseInt(value(), 10);
    else if (arg === "--pool-size") options.poolSize = Number.parseInt(value(), 10);
    else if (arg === "--adapters") options.adapters = stringList();
    else if (arg === "--modes") options.modes = stringList();
    else if (arg === "--out") options.out = value();
    else if (arg === "--json") options.json = true;
    else if (arg === "--no-queries") options.includeQueries = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const out = options.out ?? path.join("benchmarks", "results", `${options.suite ?? "smoke"}.json`);
  const config = resolveBenchmarkConfig(options.suite ?? "smoke", options);
  if (options.includeQueries !== undefined) config.includeQueries = options.includeQueries;
  const manifest = await runBenchmark(config);
  if (out !== "-") {
    const absolute = path.isAbsolute(out) ? out : path.join(ROOT, out);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  if (options.json) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  const summary = manifest.summary;
  console.log(
    `Memory retrieval benchmark (${manifest.suite}, seed ${manifest.seed}): ` +
      `${summary.supportedCells} supported / ${summary.unsupportedCells} unsupported cells, ` +
      `${summary.failedQueries} failed quer${summary.failedQueries === 1 ? "y" : "ies"}, ` +
      `${summary.totalMeasuredAttempts} measured attempts`,
  );
  if (manifest.skippedAdapters.length > 0) {
    console.log(
      `Skipped adapters: ${manifest.skippedAdapters
        .map((entry) => `${entry.adapter} (${entry.reason})`)
        .join(", ")}`,
    );
  }
  if (out !== "-") console.log(`Manifest: ${out}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
