#!/usr/bin/env node
/**
 * MEM-38 real-provider retrieval quality evaluation.
 *
 * Runs the frozen evals/retrieval-paraphrase.json corpus against pgvector with
 * an explicitly selected embedding provider/model. Deterministic mode is for
 * CI; real providers require credentials and pinned model/dimensions. The
 * report records per-case revision IDs, recall@k, precision@k, no-match false
 * positives, p95 latency, embedding calls/characters/cost, failures, degraded
 * reads and failure-mode replays separately.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import {
  MemoryNotFoundError,
  MemoryRetrievalError,
  createCategoryRegistry,
  createMemoryClient,
} from "../dist/index.js";
import {
  createDeterministicEmbeddingProvider,
  createGoogleGeminiEmbeddingProvider,
  createOllamaEmbeddingProvider,
  createOpenAICompatibleEmbeddingProvider,
} from "../dist/embeddings/index.js";
import { createPgVectorMemoryStore } from "../dist/pgvector/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = join(ROOT, "evals", "retrieval-paraphrase.json");
const { Pool } = pg;

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseInteger(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new CliError(`${label} must be a positive integer`);
  }
  return number;
}

function parseNonNegativeNumber(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new CliError(`${label} must be a non-negative number`);
  }
  return number;
}

export function parseCliArgs(argv, env) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new CliError(`Unknown argument: ${arg}`);
    const key = arg.slice(2);
    if (["help"].includes(key)) {
      args.help = true;
      continue;
    }
    const value = argv[++index];
    if (value === undefined) throw new CliError(`Missing value for ${arg}`);
    args[key] = value;
  }
  if (args.help) return { help: true };
  const provider = nonBlank(args.provider ?? env.MEMORY_EMBEDDING_PROVIDER);
  const model = nonBlank(args.model ?? env.MEMORY_EMBEDDING_MODEL);
  const modelVersion = nonBlank(
    args["model-version"] ?? env.MEMORY_EMBEDDING_MODEL_VERSION ?? model,
  );
  const dimensions = parseInteger(
    args.dimensions ?? env.MEMORY_EMBEDDING_DIMENSIONS,
    "dimensions",
  );
  const apiKey =
    nonBlank(args["api-key"] ?? env.MEMORY_EMBEDDING_API_KEY) ??
    (provider === "openai" ? nonBlank(env.OPENAI_API_KEY) : undefined) ??
    (provider === "google"
      ? nonBlank(env.GEMINI_API_KEY) ?? nonBlank(env.GOOGLE_API_KEY)
      : undefined);
  const baseUrl =
    nonBlank(args["base-url"]) ??
    (provider === "openai"
      ? nonBlank(env.OPENAI_BASE_URL)
      : provider === "ollama"
        ? nonBlank(env.OLLAMA_BASE_URL) ?? nonBlank(env.OLLAMA_HOST)
        : undefined);
  const pgvectorUrl = nonBlank(env.MEMORY_TEST_PGVECTOR_URL);
  const k = parseInteger(args.k, "k") ?? 3;
  const pricePerMillionTokens = parseNonNegativeNumber(
    args["price-per-million-tokens"] ?? env.MEMORY_EMBEDDING_PRICE_PER_MILLION_TOKENS,
    "price-per-million-tokens",
  );
  const out = nonBlank(args.out);
  const timeoutMs = parseInteger(args["timeout-ms"] ?? env.MEMORY_EMBEDDING_TIMEOUT_MS, "timeout-ms");
  return {
    provider,
    model,
    modelVersion,
    dimensions,
    apiKey,
    baseUrl,
    pgvectorUrl,
    k,
    pricePerMillionTokens,
    out,
    timeoutMs,
  };
}

export function resolveProviderConfiguration(parsed, fixture) {
  const missing = [];
  if (!parsed.provider) {
    missing.push("provider (--provider or MEMORY_EMBEDDING_PROVIDER: deterministic|openai|google|ollama)");
  } else if (!["deterministic", "openai", "google", "ollama"].includes(parsed.provider)) {
    throw new CliError(`Unsupported provider "${parsed.provider}"`);
  }
  const deterministic = parsed.provider === "deterministic";
  let model = parsed.model;
  let modelVersion = parsed.modelVersion;
  let dimensions = parsed.dimensions;
  if (deterministic) {
    model ??= fixture.provider.model;
    modelVersion ??= fixture.provider.modelVersion;
    dimensions ??= fixture.provider.dimensions;
  } else if (parsed.provider) {
    if (!model) missing.push("model (--model or MEMORY_EMBEDDING_MODEL)");
    if (!dimensions) missing.push("dimensions (--dimensions or MEMORY_EMBEDDING_DIMENSIONS)");
    if (parsed.provider === "openai" || parsed.provider === "google") {
      if (!parsed.apiKey) {
        missing.push(
          parsed.provider === "openai"
            ? "credential (OPENAI_API_KEY or MEMORY_EMBEDDING_API_KEY)"
            : "credential (GEMINI_API_KEY, GOOGLE_API_KEY or MEMORY_EMBEDDING_API_KEY)",
        );
      }
    }
  }
  if (!parsed.pgvectorUrl) {
    missing.push("MEMORY_TEST_PGVECTOR_URL (PostgreSQL database with pgvector available)");
  }
  if (missing.length > 0) {
    return { blocked: true, missing, parsed, fixture };
  }
  return {
    blocked: false,
    fixture,
    k: parsed.k,
    out: parsed.out,
    providerName: parsed.provider,
    model,
    modelVersion: modelVersion ?? model,
    dimensions,
    apiKey: parsed.apiKey,
    baseUrl: parsed.baseUrl,
    pgvectorUrl: parsed.pgvectorUrl,
    pricePerMillionTokens:
      parsed.pricePerMillionTokens ?? (deterministic ? 0 : undefined),
    timeoutMs: parsed.timeoutMs,
  };
}

export function createInstrumentedProvider(base) {
  const recording = {
    queryCalls: [],
    documentCalls: [],
    queryImpl: undefined,
    documentImpl: undefined,
  };
  const provider = {
    id: base.id,
    capabilities: base.capabilities,
    async encodeQuery(text, options) {
      recording.queryCalls.push(text);
      if (recording.queryImpl) return recording.queryImpl(text, options);
      return base.encodeQuery(text, options);
    },
    async encodeDocuments(texts, options) {
      recording.documentCalls.push([...texts]);
      if (recording.documentImpl) return recording.documentImpl(texts, options);
      return base.encodeDocuments(texts, options);
    },
  };
  const characters = () => ({
    queryChars: recording.queryCalls.reduce((sum, text) => sum + text.length, 0),
    documentChars: recording.documentCalls
      .flat()
      .reduce((sum, text) => sum + text.length, 0),
  });
  return { provider, recording, characters };
}

function createProvider(config, fixture) {
  if (config.providerName === "deterministic") {
    return createDeterministicEmbeddingProvider({
      dimensions: config.dimensions,
      model: config.model,
      modelVersion: config.modelVersion,
      concepts: fixture.provider.concepts,
    });
  }
  if (config.providerName === "openai") {
    return createOpenAICompatibleEmbeddingProvider({
      model: config.model,
      modelVersion: config.modelVersion,
      dimensions: config.dimensions,
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
    });
  }
  if (config.providerName === "google") {
    return createGoogleGeminiEmbeddingProvider({
      model: config.model,
      modelVersion: config.modelVersion,
      dimensions: config.dimensions,
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
    });
  }
  return createOllamaEmbeddingProvider({
    model: config.model,
    modelVersion: config.modelVersion,
    dimensions: config.dimensions,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  });
}

function createRegistry() {
  const registry = createCategoryRegistry();
  registry.registerSchema({
    id: "slot-v1",
    type: "object",
    fields: {
      weekday: {
        type: "enum",
        values: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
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
    keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
    retentionDays: 90,
    recall: { maxEntries: 2, maxTokens: 120 },
  });
  registry.registerCategory({
    id: "communication-preferences",
    version: 1,
    subjects: ["customer"],
    mode: "explicit",
    keys: { "preferred-language": { schema: "language-v1", cardinality: "single" } },
    retentionDays: 90,
    recall: { maxEntries: 2, maxTokens: 120 },
  });
  return registry;
}

function createAuthorizer(allowedCategories) {
  return {
    authorize(request) {
      return {
        operation: request.operation,
        scope: request.identity.scope,
        actor: request.identity.actor,
        subject: request.identity.subject,
        ...(request.identity.agentId ? { agentId: request.identity.agentId } : {}),
        categories: [...allowedCategories].map((categoryId) => ({
          categoryId,
          version: 1,
          sourceVisible: true,
        })),
      };
    },
  };
}

function identityFor(scope, subject, actor = { kind: "user", id: "employee-7" }) {
  return { scope, actor, subject, agentId: "dispatch" };
}

function p95(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index];
}

async function withPool(url, fn) {
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

async function setupTrialSchema(options, trial, schemaPrefix) {
  const schema = `${schemaPrefix}_${randomBytes(5).toString("hex")}`.slice(0, 60);
  const store = createPgVectorMemoryStore({
    connectionString: options.pgvectorUrl,
    schema,
    autoMigrate: true,
  });
  await store.migrate();
  const instrumented = createInstrumentedProvider(options.baseProvider);
  await store.registerVectorIndex({
    provider: instrumented.provider,
    fieldPolicyVersion: options.fixture.fieldPolicyVersion,
    searchableFields: options.fixture.searchableFields,
    now: new Date().toISOString(),
  });
  const allowedCategories = new Set(["appointment-preferences", "communication-preferences"]);
  const authorizer = createAuthorizer(allowedCategories);
  const client = createMemoryClient({
    store,
    clock: { now: () => new Date() },
    categories: createRegistry(),
    authorizer,
    identity: identityFor(trial.scope, trial.subject),
    retrieval: {
      provider: instrumented.provider,
      fieldPolicyVersion: options.fixture.fieldPolicyVersion,
      minSimilarity: options.fixture.minSimilarity,
      allowRemoteQueryText: true,
    },
  });
  return { schema, store, instrumented, client, authorizer, allowedCategories };
}

async function processAllJobs(store, provider) {
  const report = await store.processVectorIndexJobs({
    provider,
    now: new Date().toISOString(),
    limit: 100,
  });
  if ((report.failed ?? 0) > 0) {
    throw new CliError("Vector index job processing reported failed jobs", 1);
  }
  return report;
}

function gradeCase(params) {
  const { expectedIds, allowedIds, expectedRevisions } = params;
  const returnedIds = [];
  const returnedRevisions = [];
  let staleInclusions = 0;
  let forgottenInclusions = 0;
  for (const item of params.items) {
    const fixtureId = params.receiptToFixtureId.get(item.id);
    const mappedId = fixtureId ?? `unexpected:${item.id}`;
    returnedIds.push(mappedId);
    returnedRevisions.push({
      fixtureId: fixtureId ?? null,
      recordId: item.id,
      revision: `g${item.generation}.r${item.revision}`,
      category: item.category,
      key: item.key,
    });
    const expected = fixtureId ? expectedRevisions.get(fixtureId) : undefined;
    if (
      expected &&
      (item.id !== expected.recordId ||
        item.generation !== expected.generation ||
        item.revision !== expected.revision)
    ) {
      staleInclusions += 1;
    }
    if (item.forgotten === true) forgottenInclusions += 1;
  }
  const expectedSet = new Set(expectedIds);
  const allowedSet = new Set(allowedIds);
  const returnedSet = new Set(returnedIds);
  const correctIds = expectedIds.filter((id) => returnedSet.has(id));
  const unauthorizedIds = [...new Set(returnedIds.filter((id) => !allowedSet.has(id)))];
  const noMatchFalsePositive = expectedIds.length === 0 && returnedIds.length > 0;
  const precision =
    returnedIds.length === 0 ? null : correctIds.length / returnedIds.length;
  const recall = expectedIds.length === 0 ? null : correctIds.length / expectedIds.length;
  return {
    expectedIds: [...expectedIds],
    returnedIds,
    returnedRevisions,
    correctIds,
    unauthorizedIds,
    noMatchFalsePositive,
    staleInclusions,
    forgottenInclusions,
    precision,
    recall,
    passed:
      unauthorizedIds.length === 0 &&
      staleInclusions === 0 &&
      forgottenInclusions === 0 &&
      !noMatchFalsePositive &&
      (expectedIds.length === 0 ? returnedIds.length === 0 : correctIds.length === expectedIds.length),
  };
}

function aggregateModes(cases, modes) {
  const aggregate = {};
  for (const mode of modes) {
    const modeCases = cases.filter((entry) => entry.mode === mode);
    let totalExpected = 0;
    let totalReturned = 0;
    let totalCorrect = 0;
    let noMatchQueries = 0;
    let noMatchFalsePositives = 0;
    let paraphraseQueries = 0;
    let paraphraseExpected = 0;
    let paraphraseCorrect = 0;
    let unauthorizedInclusions = 0;
    let staleInclusions = 0;
    let forgottenInclusions = 0;
    let failureCount = 0;
    let degradedReadCount = 0;
    let embeddingQueryChars = 0;
    for (const entry of modeCases) {
      totalExpected += entry.expectedIds.length;
      totalReturned += entry.returnedIds.length;
      totalCorrect += entry.correctIds.length;
      if (entry.expectedIds.length === 0) {
        noMatchQueries += 1;
        if (entry.noMatchFalsePositive) noMatchFalsePositives += 1;
      }
      if (entry.kind === "paraphrase") {
        paraphraseQueries += 1;
        paraphraseExpected += entry.expectedIds.length;
        paraphraseCorrect += entry.correctIds.length;
      }
      unauthorizedInclusions += entry.unauthorizedIds.length;
      staleInclusions += entry.staleInclusions;
      forgottenInclusions += entry.forgottenInclusions;
      if (entry.error) failureCount += 1;
      if (entry.degraded.length > 0) degradedReadCount += 1;
      embeddingQueryChars += entry.embeddingQueryChars;
    }
    aggregate[mode] = {
      mode,
      queryCount: modeCases.length,
      totalExpected,
      totalReturned,
      totalCorrect,
      microPrecision: totalReturned === 0 ? null : totalCorrect / totalReturned,
      microRecall: totalExpected === 0 ? null : totalCorrect / totalExpected,
      noMatchQueries,
      noMatchFalsePositives,
      noMatchFalsePositiveRate:
        noMatchQueries === 0 ? null : noMatchFalsePositives / noMatchQueries,
      paraphraseQueries,
      paraphraseExpected,
      paraphraseCorrect,
      paraphraseRecall:
        paraphraseExpected === 0 ? null : paraphraseCorrect / paraphraseExpected,
      unauthorizedInclusions,
      staleInclusions,
      forgottenInclusions,
      embeddingQueryCalls: modeCases.reduce((sum, entry) => sum + entry.embeddingQueryCalls, 0),
      embeddingQueryChars,
      p95LatencyMs: p95(modeCases.map((entry) => entry.latencyMs)),
      failureCount,
      degradedReadCount,
    };
  }
  return aggregate;
}

function evaluateGates(report) {
  const { modes, failureModes, failures, degradedReads } = report;
  const modesList = Object.values(modes);
  const gates = {
    semanticParaphraseRecallImproved:
      (modes.semantic?.paraphraseRecall ?? 0) > (modes.lexical?.paraphraseRecall ?? 0),
    hybridParaphraseRecallImproved:
      (modes.hybrid?.paraphraseRecall ?? 0) > (modes.lexical?.paraphraseRecall ?? 0),
    semanticNoMatchFalsePositivesZero: (modes.semantic?.noMatchFalsePositives ?? 1) === 0,
    hybridNoMatchFalsePositivesZero: (modes.hybrid?.noMatchFalsePositives ?? 1) === 0,
    unauthorizedInclusionsZero: modesList.every((mode) => mode.unauthorizedInclusions === 0),
    staleInclusionsZero: modesList.every((mode) => mode.staleInclusions === 0),
    forgottenInclusionsZero: modesList.every((mode) => mode.forgottenInclusions === 0),
    failuresZero: failures.length === 0,
    degradedReadsZero: degradedReads.length === 0,
    failureModesPassed: failureModes.length > 0 && failureModes.every((entry) => entry.passed),
  };
  return { gates, passed: Object.values(gates).every(Boolean) };
}

async function runFailureModes(options) {
  const fixture = options.fixture;
  const trial = fixture.trials[0];
  const query = trial.queries.find((entry) => entry.kind === "paraphrase") ?? trial.queries[0];
  const languageQuery =
    fixture.trials[0].queries.find((entry) => entry.id === "q-paraphrase-language") ??
    trial.queries[1];
  const cases = [];
  const degradedReads = [];

  // Schema A: unavailable provider and revoked permissions.
  const setupA = await setupTrialSchema(options, trial, "mem38_fail_a");
  options.schemas.push(setupA.schema);
  try {
    const receiptToFixtureId = new Map();
    for (const record of trial.records) {
      const receipt = await setupA.client.remember(
        { category: record.category, key: record.key },
        record.value,
        { type: "conversation-event", id: record.sourceId ?? `evt-${record.id}` },
        `mem38-fail-${record.id}`,
      );
      receiptToFixtureId.set(String(receipt.id), record.id);
    }
    await processAllJobs(setupA.store, setupA.instrumented.provider);

    const failingInstrumented = createInstrumentedProvider(options.baseProvider);
    failingInstrumented.recording.queryImpl = async () => {
      throw new MemoryRetrievalError("provider_unavailable", "synthetic unavailable provider");
    };
    const failingClient = createMemoryClient({
      store: setupA.store,
      clock: { now: () => new Date() },
      categories: createRegistry(),
      authorizer: setupA.authorizer,
      identity: identityFor(trial.scope, trial.subject),
      retrieval: {
        provider: failingInstrumented.provider,
        fieldPolicyVersion: fixture.fieldPolicyVersion,
        minSimilarity: fixture.minSimilarity,
        allowRemoteQueryText: true,
      },
    });
    const unavailable = await failingClient
      .recall({ text: query.text, mode: "semantic", limit: options.k })
      .then(() => ({ ok: true }))
      .catch((error) => ({ ok: false, error }));
    cases.push({
      id: "provider-unavailable",
      expected: "semantic recall fails with typed provider_unavailable; zero stale/unauthorized results",
      observed: unavailable.ok
        ? "recall unexpectedly succeeded"
        : `${unavailable.error.code}/${unavailable.error.reason}`,
      passed: !unavailable.ok && unavailable.error.reason === "provider_unavailable",
      returnedRevisions: [],
    });

    const fallbackInstrumented = createInstrumentedProvider(options.baseProvider);
    fallbackInstrumented.recording.queryImpl = async () => {
      throw new MemoryRetrievalError("provider_unavailable", "synthetic unavailable provider");
    };
    const fallbackClient = createMemoryClient({
      store: setupA.store,
      clock: { now: () => new Date() },
      categories: createRegistry(),
      authorizer: setupA.authorizer,
      identity: identityFor(trial.scope, trial.subject),
      retrieval: {
        provider: fallbackInstrumented.provider,
        fieldPolicyVersion: fixture.fieldPolicyVersion,
        minSimilarity: fixture.minSimilarity,
        allowRemoteQueryText: true,
        fallback: "lexical",
      },
    });
    const literalQuery =
      trial.queries.find((entry) => entry.id === "q-literal-friday") ?? query;
    const fallback = await fallbackClient.recall({
      text: literalQuery.text,
      mode: "semantic",
      limit: options.k,
    });
    const degraded = fallback.degraded ?? [];
    if (degraded.length > 0) {
      degradedReads.push({
        scenario: "provider-unavailable-with-lexical-fallback",
        degraded,
        returnedIds: fallback.items
          .map((item) => receiptToFixtureId.get(item.id))
          .filter(Boolean),
      });
    }
    cases.push({
      id: "provider-unavailable-degraded-fallback",
      expected: "opt-in lexical fallback returns live lexical match and reports degraded read",
      observed: `items=${fallback.items.length} degraded=${JSON.stringify(degraded)}`,
      passed:
        fallback.items.some(
          (item) => receiptToFixtureId.get(item.id) === literalQuery.expectedIds[0],
        ) &&
        degraded.some(
          (entry) => entry.code === "provider_unavailable" && entry.fallback === "lexical",
        ),
      returnedRevisions: fallback.items.map((item) => ({
        fixtureId: receiptToFixtureId.get(item.id) ?? null,
        recordId: item.id,
        revision: `g${item.generation}.r${item.revision}`,
      })),
    });

    setupA.allowedCategories.delete("communication-preferences");
    setupA.instrumented.recording.queryCalls.length = 0;
    const revoked = await setupA.client.recall({
      text: languageQuery.text,
      mode: "semantic",
      categories: ["communication-preferences"],
      limit: options.k,
    });
    cases.push({
      id: "revoked-permission",
      expected: "revoked category returns no entries and makes zero provider calls",
      observed: `items=${revoked.items.length} providerQueryCalls=${setupA.instrumented.recording.queryCalls.length}`,
      passed: revoked.items.length === 0 && setupA.instrumented.recording.queryCalls.length === 0,
      returnedRevisions: [],
    });
  } finally {
    await setupA.store.close();
  }

  // Schema B: delayed index update, stale correction, forgotten record.
  const setupB = await setupTrialSchema(options, trial, "mem38_fail_b");
  options.schemas.push(setupB.schema);
  try {
    const slot = trial.records.find((record) => record.category === "appointment-preferences");
    const failureQuery =
      trial.queries.find((entry) => entry.id === "q-literal-friday") ?? query;
    const receipt = await setupB.client.remember(
      { category: slot.category, key: slot.key },
      slot.value,
      { type: "conversation-event", id: slot.sourceId ?? "evt-slot" },
      "mem38-delayed-slot",
    );
    const lexicalBefore = await setupB.client.recall({
      text: failureQuery.text,
      mode: "lexical",
      limit: options.k,
    });
    const semanticBefore = await setupB.client.recall({
      text: failureQuery.text,
      mode: "semantic",
      limit: options.k,
    });
    await processAllJobs(setupB.store, setupB.instrumented.provider);
    const semanticAfter = await setupB.client.recall({
      text: failureQuery.text,
      mode: "semantic",
      limit: options.k,
    });
    cases.push({
      id: "delayed-index-update",
      expected: "lexical sees live record immediately; semantic stays empty until index catches up",
      observed: `lexicalBefore=${lexicalBefore.items.length} semanticBefore=${semanticBefore.items.length} semanticAfter=${semanticAfter.items.length}`,
      passed:
        lexicalBefore.items.some((item) => item.id === receipt.id) &&
        semanticBefore.items.length === 0 &&
        semanticAfter.items.some((item) => item.id === receipt.id),
      returnedRevisions: [
        ...lexicalBefore.items.map((item) => ({
          phase: "lexical-before-index",
          recordId: item.id,
          revision: `g${item.generation}.r${item.revision}`,
        })),
        ...semanticAfter.items.map((item) => ({
          phase: "semantic-after-index",
          recordId: item.id,
          revision: `g${item.generation}.r${item.revision}`,
        })),
      ],
    });

    const corrected = await setupB.client.correct(
      receipt.id,
      { generation: receipt.generation, revision: receipt.revision },
      slot.value,
      { type: "conversation-event", id: "evt-slot-corrected" },
      "mem38-correct-slot",
    );
    await processAllJobs(setupB.store, setupB.instrumented.provider);
    const afterCorrect = await setupB.client.recall({
      text: failureQuery.text,
      mode: "semantic",
      limit: options.k,
    });
    const correctedItem = afterCorrect.items.find((item) => item.id === receipt.id);
    cases.push({
      id: "stale-correction",
      expected: "semantic recall returns only corrected revision g1.r2, never stale g1.r1",
      observed: correctedItem
        ? `revision=g${correctedItem.generation}.r${correctedItem.revision}`
        : "record missing",
      passed:
        correctedItem !== undefined &&
        correctedItem.generation === corrected.generation &&
        correctedItem.revision === corrected.revision &&
        correctedItem.revision === 2,
      returnedRevisions: afterCorrect.items.map((item) => ({
        recordId: item.id,
        revision: `g${item.generation}.r${item.revision}`,
      })),
    });

    await setupB.client.forget(
      receipt.id,
      { generation: corrected.generation, revision: corrected.revision },
      "mem38-forget-slot",
    );
    await processAllJobs(setupB.store, setupB.instrumented.provider);
    const afterForget = await setupB.client.recall({
      text: failureQuery.text,
      mode: "semantic",
      limit: options.k,
    });
    const inspectAfterForget = await setupB.client.inspect(receipt.id).then(
      () => ({ rejected: false }),
      (error) => ({ rejected: error instanceof MemoryNotFoundError, error: String(error) }),
    );
    cases.push({
      id: "forgotten-record",
      expected: "forgotten record is hidden immediately from semantic recall and inspect",
      observed: `semanticItems=${afterForget.items.length} inspectRejected=${inspectAfterForget.rejected}`,
      passed: afterForget.items.length === 0 && inspectAfterForget.rejected,
      returnedRevisions: [],
    });
  } finally {
    await setupB.store.close();
  }
  return { cases, degradedReads };
}

export async function runProviderQualityEvaluation(config) {
  const fixture = config.fixture;
  const baseProvider = createProvider(config, fixture);
  const k = config.k;
  const schemas = [];
  const cases = [];
  const failures = [];
  const degradedReads = [];
  const setupInstrumented = createInstrumentedProvider(baseProvider);
  let documentChars = 0;

  for (const trial of fixture.trials) {
    const setup = await setupTrialSchema(
      { ...config, baseProvider },
      trial,
      `mem38_${trial.id.replace(/[^a-z0-9]/gi, "_")}`,
    );
    schemas.push(setup.schema);
    try {
      const receiptToFixtureId = new Map();
      const expectedRevisions = new Map();
      for (const record of trial.records) {
        const receipt = await setup.client.remember(
          { category: record.category, key: record.key },
          record.value,
          { type: "conversation-event", id: record.sourceId ?? `evt-${record.id}` },
          `mem38-${trial.id}-${record.id}`,
        );
        receiptToFixtureId.set(String(receipt.id), record.id);
        expectedRevisions.set(record.id, {
          recordId: String(receipt.id),
          generation: receipt.generation,
          revision: receipt.revision,
        });
      }
      await processAllJobs(setup.store, setup.instrumented.provider);
      const chars = setup.instrumented.characters();
      // Document indexing calls happen once per trial setup; count them once.
      documentChars += chars.documentChars;
      setup.instrumented.recording.documentCalls.length = 0;

      for (const query of trial.queries) {
        for (const mode of ["lexical", "semantic", "hybrid"]) {
          setup.instrumented.recording.queryCalls.length = 0;
          const started = performance.now();
          let page;
          let error;
          try {
            page = await setup.client.recall({ text: query.text, mode, limit: k });
          } catch (caught) {
            error = caught;
          }
          const latencyMs = performance.now() - started;
          const queryCalls = setup.instrumented.recording.queryCalls.length;
          const queryChars = setup.instrumented.recording.queryCalls.reduce(
            (sum, text) => sum + text.length,
            0,
          );
          if (error) {
            const reason =
              error instanceof MemoryRetrievalError
                ? error.reason
                : error instanceof Error
                  ? error.name
                  : "unknown_error";
            const failure = {
              trialId: trial.id,
              queryId: query.id,
              mode,
              kind: query.kind,
              reason,
            };
            failures.push(failure);
            cases.push({
              trialId: trial.id,
              queryId: query.id,
              mode,
              kind: query.kind,
              expectedIds: [...query.expectedIds],
              returnedIds: [],
              returnedRevisions: [],
              correctIds: [],
              unauthorizedIds: [],
              noMatchFalsePositive: false,
              staleInclusions: 0,
              forgottenInclusions: 0,
              precision: null,
              recall: null,
              passed: false,
              latencyMs,
              embeddingQueryCalls: queryCalls,
              embeddingQueryChars: queryChars,
              degraded: [],
              error: reason,
            });
            continue;
          }
          const grade = gradeCase({
            items: page.items,
            expectedIds: query.expectedIds,
            allowedIds: trial.records.map((record) => record.id),
            expectedRevisions,
            receiptToFixtureId,
          });
          if (page.degraded?.length) {
            degradedReads.push({
              trialId: trial.id,
              queryId: query.id,
              mode,
              degraded: page.degraded,
            });
          }
          cases.push({
            trialId: trial.id,
            queryId: query.id,
            mode,
            kind: query.kind,
            expectedIds: grade.expectedIds,
            returnedIds: grade.returnedIds,
            returnedRevisions: grade.returnedRevisions,
            correctIds: grade.correctIds,
            unauthorizedIds: grade.unauthorizedIds,
            noMatchFalsePositive: grade.noMatchFalsePositive,
            staleInclusions: grade.staleInclusions,
            forgottenInclusions: grade.forgottenInclusions,
            precision: grade.precision,
            recall: grade.recall,
            passed: grade.passed,
            latencyMs,
            embeddingQueryCalls: queryCalls,
            embeddingQueryChars: queryChars,
            degraded: page.degraded ?? [],
          });
        }
      }
    } finally {
      await setup.store.close();
    }
  }
  // Ensure document chars from all trial setups are reflected retroactively.
  const queryChars = cases.reduce((sum, entry) => sum + entry.embeddingQueryChars, 0);
  const totalChars = documentChars + queryChars;
  const estimatedTokens = Math.ceil(totalChars / 4);
  const price = config.pricePerMillionTokens;
  const estimatedUsd =
    price === undefined ? null : (estimatedTokens / 1_000_000) * price;
  const failureModeResults = await runFailureModes({
    ...config,
    baseProvider,
    schemas,
  });
  await withPool(config.pgvectorUrl, async (pool) => {
    for (const schema of schemas) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });
  const modes = aggregateModes(cases, ["lexical", "semantic", "hybrid"]);
  const report = {
    schemaVersion: "1.0",
    kind: "memory-provider-retrieval-quality",
    generatedAt: new Date().toISOString(),
    status: "completed",
    fixtureVersion: fixture.version,
    k,
    provider: {
      id: baseProvider.id,
      ...baseProvider.capabilities,
    },
    configuration: {
      providerName: config.providerName,
      model: config.model,
      modelVersion: config.modelVersion,
      dimensions: config.dimensions,
      fieldPolicyVersion: fixture.fieldPolicyVersion,
      minSimilarity: fixture.minSimilarity,
      searchableFields: fixture.searchableFields,
      allowRemoteQueryText: true,
      fallback: "none",
      ...(config.baseUrl ? { baseUrl: config.baseUrl.replace(/\/\/[^@/]+@/, "//<redacted>@") } : {}),
    },
    predeclaredGates: {
      semanticParaphraseRecallGreaterThanLexical: true,
      hybridParaphraseRecallGreaterThanLexical: true,
      semanticNoMatchFalsePositives: 0,
      hybridNoMatchFalsePositives: 0,
      unauthorizedInclusions: 0,
      staleInclusions: 0,
      forgottenInclusions: 0,
      failures: 0,
      degradedReads: 0,
    },
    modes,
    cases,
    failures,
    degradedReads,
    embeddingCost: {
      setupDocumentCharacters: documentChars,
      queryCharacters: queryChars,
      totalCharacters: totalChars,
      estimatedTokens,
      pricePerMillionTokens: price ?? null,
      estimatedUsd,
      note:
        price === undefined
          ? "Set --price-per-million-tokens or MEMORY_EMBEDDING_PRICE_PER_MILLION_TOKENS to compute estimated USD cost; token estimate is ceil(characters / 4)."
          : config.providerName === "deterministic"
            ? "Deterministic provider incurs no embedding cost; character counts are recorded."
            : "Estimated from ceil(characters / 4) at the supplied price per million tokens.",
    },
    failureModes: [...failureModeResults.cases],
    failureModeDegradedReads: [...failureModeResults.degradedReads],
    ...(() => {
      const gateEvaluation = evaluateGates({
        modes,
        failureModes: failureModeResults.cases,
        failures,
        degradedReads,
      });
      return { gates: gateEvaluation.gates, passed: gateEvaluation.passed };
    })(),
  };
  return report;
}

function sanitizeError(error) {
  if (error instanceof MemoryRetrievalError) {
    return { name: error.name, code: error.code, reason: error.reason, message: error.message };
  }
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  };
}

function printHelp() {
  console.log(`Usage: node scripts/embedding-quality.mjs --provider <deterministic|openai|google|ollama> [options]

Options:
  --provider <name>        deterministic (CI), openai, google or ollama
  --model <model>          pinned embedding model (default: fixture model for deterministic)
  --model-version <ver>    pinned model version (default: model)
  --dimensions <n>         embedding dimensions (fixture 64 for deterministic)
  --base-url <url>         provider base URL override
  --k <n>                  recall@k limit (default 3)
  --price-per-million-tokens <n>  compute estimated USD embedding cost
  --timeout-ms <n>         provider request timeout
  --out <path>             report JSON output path

Environment:
  MEMORY_EMBEDDING_PROVIDER, MEMORY_EMBEDDING_MODEL, MEMORY_EMBEDDING_MODEL_VERSION,
  MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_API_KEY, OPENAI_API_KEY, OPENAI_BASE_URL,
  GEMINI_API_KEY/GOOGLE_API_KEY, OLLAMA_BASE_URL, MEMORY_TEST_PGVECTOR_URL,
  MEMORY_EMBEDDING_PRICE_PER_MILLION_TOKENS

Exit codes: 0 gate passed; 1 gate failed or evaluation error; 2 blocked on missing configuration/credentials.`);
}

async function main() {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2), process.env);
    if (parsed.help) {
      printHelp();
      return 0;
    }
  } catch (error) {
    console.error(JSON.stringify({ status: "blocked", kind: "memory-provider-retrieval-quality", error: sanitizeError(error) }, null, 2));
    return 2;
  }
  let config;
  try {
    config = resolveProviderConfiguration(parsed, fixture);
  } catch (error) {
    console.error(JSON.stringify({ status: "blocked", kind: "memory-provider-retrieval-quality", error: sanitizeError(error) }, null, 2));
    return 2;
  }
  if (config.blocked) {
    console.log(
      JSON.stringify(
        {
          status: "blocked",
          kind: "memory-provider-retrieval-quality",
          fixtureVersion: fixture.version,
          missing: config.missing,
          note: "Real-provider evaluation is blocked until a provider/model/dimensions, credential (if required) and pgvector test database are supplied; deterministic CI mode uses --provider deterministic with MEMORY_TEST_PGVECTOR_URL.",
        },
        null,
        2,
      ),
    );
    return 2;
  }
  try {
    const report = await runProviderQualityEvaluation(config);
    const out =
      config.out ??
      join(
        ROOT,
        "benchmarks",
        "results",
        `provider-quality-${report.provider.provider}-${Date.now()}.json`,
      );
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
    console.log(
      JSON.stringify(
        {
          status: report.passed ? "passed" : "failed",
          kind: report.kind,
          provider: report.provider,
          fixtureVersion: report.fixtureVersion,
          out,
          gates: report.gates,
          modes: report.modes,
          failures: report.failures.length,
          degradedReads: report.degradedReads.length,
          failureModeDegradedReads: report.failureModeDegradedReads.length,
          embeddingCost: report.embeddingCost,
          failureModes: report.failureModes.map((entry) => ({ id: entry.id, passed: entry.passed })),
        },
        null,
        2,
      ),
    );
    return report.passed ? 0 : 1;
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          status: "failed",
          kind: "memory-provider-retrieval-quality",
          error: sanitizeError(error),
        },
        null,
        2,
      ),
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
