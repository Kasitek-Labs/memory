import { performance } from "node:perf_hooks";
import type {
  EmbeddingProvider,
  MemoryCategoryRegistry,
  RecallPage,
  RetrievalMode,
  Scope,
  SubjectRef,
} from "../../src/index.js";
import { createMemoryClient } from "../../src/index.js";
import { createDeterministicEmbeddingProvider } from "../../src/embeddings/index.js";
import { searchableStrings } from "../../src/retrieval/text.js";
import { isPlainRecord } from "../../src/validation/canonical.js";
import {
  FakeClock,
  TestAuthorizer,
  actors,
  createFixtureRegistry,
  customerAppointmentRules,
  fixtureSource,
  identityFor,
} from "./index.js";
import { SemanticTestStore, createRecordingProvider } from "./semantic.js";

export type RetrievalQueryKind = "paraphrase" | "literal" | "no-match" | "distractor";

export interface RetrievalFixtureRecord {
  readonly id: string;
  readonly category: string;
  readonly key: string;
  readonly value: unknown;
  readonly sourceId?: string;
}

export interface RetrievalFixtureQuery {
  readonly id: string;
  readonly kind: RetrievalQueryKind;
  readonly text: string;
  readonly expectedIds: readonly string[];
}

export interface RetrievalFixtureTrial {
  readonly id: string;
  readonly scope: Scope;
  readonly subject: SubjectRef;
  readonly records: readonly RetrievalFixtureRecord[];
  readonly queries: readonly RetrievalFixtureQuery[];
}

export interface RetrievalFixture {
  readonly version: string;
  readonly provider: {
    readonly provider: string;
    readonly model: string;
    readonly modelVersion: string;
    readonly dimensions: number;
    readonly concepts: readonly (readonly string[])[];
  };
  readonly fieldPolicyVersion: string;
  readonly minSimilarity: number;
  readonly searchableFields: Readonly<
    Record<string, Readonly<Record<string, readonly string[]>>>
  >;
  readonly trials: readonly RetrievalFixtureTrial[];
}

const QUERY_KINDS: readonly RetrievalQueryKind[] = [
  "paraphrase",
  "literal",
  "no-match",
  "distractor",
];
const MODES: readonly RetrievalMode[] = ["lexical", "semantic", "hybrid"];
export const RETRIEVAL_EVAL_K = 3;

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateScope(value: unknown, label: string, problems: string[]): void {
  if (!isPlainRecord(value)) {
    problems.push(`${label}: must be an object`);
    return;
  }
  for (const key of ["tenantId", "projectId", "environment", "namespace"] as const) {
    if (!nonBlank(value[key])) problems.push(`${label}.${key}: must be a non-blank string`);
  }
}

function validateSubject(value: unknown, label: string, problems: string[]): void {
  if (!isPlainRecord(value)) {
    problems.push(`${label}: must be an object`);
    return;
  }
  if (!nonBlank(value.type) || !nonBlank(value.id)) {
    problems.push(`${label}: type and id must be non-blank strings`);
  }
}

/**
 * Validates a versioned synthetic retrieval fixture. Rejects missing
 * expectations, duplicate IDs, cross-trial record reuse, unknown expected IDs
 * and trials without a negative control.
 */
export function validateRetrievalFixture(raw: unknown): string[] {
  const problems: string[] = [];
  if (!isPlainRecord(raw)) return ["fixture: must be an object"];
  for (const key of Object.keys(raw)) {
    if (
      ![
        "version",
        "provider",
        "fieldPolicyVersion",
        "minSimilarity",
        "searchableFields",
        "trials",
      ].includes(key)
    ) {
      problems.push(`fixture.${key}: unknown field`);
    }
  }
  if (!nonBlank(raw.version)) problems.push("fixture.version: must be a non-blank string");
  if (!nonBlank(raw.fieldPolicyVersion)) {
    problems.push("fixture.fieldPolicyVersion: must be a non-blank string");
  }
  if (
    typeof raw.minSimilarity !== "number" ||
    !Number.isFinite(raw.minSimilarity) ||
    raw.minSimilarity < -1 ||
    raw.minSimilarity > 1
  ) {
    problems.push("fixture.minSimilarity: must be a finite number between -1 and 1");
  }
  if (!isPlainRecord(raw.provider)) {
    problems.push("fixture.provider: must be an object");
  } else {
    const provider = raw.provider;
    if (!nonBlank(provider.provider)) problems.push("fixture.provider.provider: required");
    if (!nonBlank(provider.model)) problems.push("fixture.provider.model: required");
    if (!nonBlank(provider.modelVersion)) {
      problems.push("fixture.provider.modelVersion: required");
    }
    if (
      typeof provider.dimensions !== "number" ||
      !Number.isSafeInteger(provider.dimensions) ||
      provider.dimensions < 1
    ) {
      problems.push("fixture.provider.dimensions: must be a positive integer");
    }
    if (
      !Array.isArray(provider.concepts) ||
      provider.concepts.some(
        (group) =>
          !Array.isArray(group) || group.some((word) => typeof word !== "string"),
      )
    ) {
      problems.push("fixture.provider.concepts: must be an array of string arrays");
    }
  }
  if (!isPlainRecord(raw.searchableFields)) {
    problems.push("fixture.searchableFields: must be an object");
  } else {
    for (const [category, keys] of Object.entries(raw.searchableFields)) {
      if (!isPlainRecord(keys)) {
        problems.push(`fixture.searchableFields.${category}: must be an object`);
        continue;
      }
      for (const [key, fields] of Object.entries(keys)) {
        if (
          !Array.isArray(fields) ||
          fields.some((field) => typeof field !== "string" || field.length === 0)
        ) {
          problems.push(
            `fixture.searchableFields.${category}.${key}: must be string arrays`,
          );
        }
      }
    }
  }
  if (!Array.isArray(raw.trials) || raw.trials.length === 0) {
    problems.push("fixture.trials: must be a non-empty array");
    return problems;
  }
  const trialIds = new Set<string>();
  const recordIds = new Set<string>();
  const queryIds = new Set<string>();
  raw.trials.forEach((trial, trialIndex) => {
    const trialLabel = `fixture.trials[${trialIndex}]`;
    if (!isPlainRecord(trial)) {
      problems.push(`${trialLabel}: must be an object`);
      return;
    }
    for (const key of Object.keys(trial)) {
      if (!["id", "scope", "subject", "records", "queries"].includes(key)) {
        problems.push(`${trialLabel}.${key}: unknown field`);
      }
    }
    if (!nonBlank(trial.id)) {
      problems.push(`${trialLabel}.id: must be a non-blank string`);
    } else if (trialIds.has(trial.id)) {
      problems.push(`${trialLabel}.id: duplicate trial id "${trial.id}"`);
    } else {
      trialIds.add(trial.id);
    }
    validateScope(trial.scope, `${trialLabel}.scope`, problems);
    validateSubject(trial.subject, `${trialLabel}.subject`, problems);
    const trialRecordIds = new Set<string>();
    if (!Array.isArray(trial.records) || trial.records.length === 0) {
      problems.push(`${trialLabel}.records: must be a non-empty array`);
    } else {
      trial.records.forEach((record, recordIndex) => {
        const recordLabel = `${trialLabel}.records[${recordIndex}]`;
        if (!isPlainRecord(record)) {
          problems.push(`${recordLabel}: must be an object`);
          return;
        }
        if (!nonBlank(record.id)) {
          problems.push(`${recordLabel}.id: must be a non-blank string`);
        } else if (recordIds.has(record.id)) {
          problems.push(
            `${recordLabel}.id: duplicate or cross-trial reused record id "${record.id}"`,
          );
        } else {
          recordIds.add(record.id);
          trialRecordIds.add(record.id);
        }
        if (!nonBlank(record.category)) problems.push(`${recordLabel}.category: required`);
        if (!nonBlank(record.key)) problems.push(`${recordLabel}.key: required`);
        if (!("value" in record)) problems.push(`${recordLabel}.value: required`);
      });
    }
    if (!Array.isArray(trial.queries) || trial.queries.length === 0) {
      problems.push(`${trialLabel}.queries: must be a non-empty array`);
      return;
    }
    let negativeControls = 0;
    trial.queries.forEach((query, queryIndex) => {
      const queryLabel = `${trialLabel}.queries[${queryIndex}]`;
      if (!isPlainRecord(query)) {
        problems.push(`${queryLabel}: must be an object`);
        return;
      }
      if (!nonBlank(query.id)) {
        problems.push(`${queryLabel}.id: must be a non-blank string`);
      } else if (queryIds.has(query.id)) {
        problems.push(`${queryLabel}.id: duplicate query id "${query.id}"`);
      } else {
        queryIds.add(query.id);
      }
      if (!QUERY_KINDS.includes(query.kind as RetrievalQueryKind)) {
        problems.push(`${queryLabel}.kind: unsupported query kind`);
      }
      if (!nonBlank(query.text)) problems.push(`${queryLabel}.text: required`);
      if (!Array.isArray(query.expectedIds)) {
        problems.push(`${queryLabel}.expectedIds: missing expectation array`);
      } else {
        if (query.expectedIds.length === 0) negativeControls += 1;
        const seen = new Set<string>();
        for (const expected of query.expectedIds) {
          if (typeof expected !== "string" || expected.length === 0) {
            problems.push(`${queryLabel}.expectedIds: must contain non-blank ids`);
            continue;
          }
          if (seen.has(expected)) {
            problems.push(`${queryLabel}.expectedIds: duplicate expected id "${expected}"`);
          }
          seen.add(expected);
          if (!trialRecordIds.has(expected)) {
            problems.push(
              `${queryLabel}.expectedIds: "${expected}" is not a record in trial "${String(trial.id)}"`,
            );
          }
        }
      }
    });
    if (negativeControls === 0) {
      problems.push(`${trialLabel}.queries: needs at least one empty-expectation negative control`);
    }
  });
  return problems;
}

export interface QueryGrade {
  readonly expectedIds: readonly string[];
  readonly returnedIds: readonly string[];
  readonly correctIds: readonly string[];
  readonly unauthorizedIds: readonly string[];
  readonly precision: number | null;
  readonly recall: number | null;
  readonly noMatchFalsePositive: boolean;
  readonly passed: boolean;
}

export function gradeRetrievalQuery(input: {
  readonly expectedIds: readonly string[];
  readonly returnedIds: readonly string[];
  readonly allowedIds: readonly string[];
}): QueryGrade {
  const expected = new Set(input.expectedIds);
  const allowed = new Set(input.allowedIds);
  const returned = [...new Set(input.returnedIds)];
  const correctIds = returned.filter((id) => expected.has(id));
  const unauthorizedIds = returned.filter((id) => !allowed.has(id));
  const precision =
    returned.length === 0 ? null : correctIds.length / returned.length;
  const recall =
    expected.size === 0 ? null : correctIds.length / expected.size;
  const noMatchFalsePositive = expected.size === 0 && returned.length > 0;
  const expectedSetSatisfied =
    expected.size === 0
      ? returned.length === 0
      : [...expected].every((id) => returned.includes(id));
  const passed =
    unauthorizedIds.length === 0 &&
    noMatchFalsePositive === false &&
    expectedSetSatisfied;
  return {
    expectedIds: [...expected],
    returnedIds: returned,
    correctIds,
    unauthorizedIds,
    precision,
    recall,
    noMatchFalsePositive,
    passed,
  };
}

export interface RetrievalModeMetrics {
  readonly mode: RetrievalMode;
  readonly queryCount: number;
  readonly totalExpected: number;
  readonly totalReturned: number;
  readonly totalCorrect: number;
  readonly microPrecision: number | null;
  readonly microRecall: number | null;
  readonly noMatchQueries: number;
  readonly noMatchFalsePositives: number;
  readonly noMatchFalsePositiveRate: number | null;
  readonly paraphraseQueries: number;
  readonly paraphraseExpected: number;
  readonly paraphraseCorrect: number;
  readonly paraphraseRecall: number | null;
  readonly embeddingQueryCalls: number;
  readonly embeddingQueryChars: number;
  readonly p95LatencyMs: number;
}

export interface RetrievalEvalCase {
  readonly trialId: string;
  readonly queryId: string;
  readonly kind: RetrievalQueryKind;
  readonly mode: RetrievalMode;
  readonly expectedIds: readonly string[];
  readonly returnedIds: readonly string[];
  readonly grade: QueryGrade;
}

export interface RetrievalEvaluationReport {
  readonly fixtureVersion: string;
  readonly k: number;
  readonly provider: RetrievalFixture["provider"];
  readonly modes: Readonly<Record<RetrievalMode, RetrievalModeMetrics>>;
  readonly cases: readonly RetrievalEvalCase[];
}

export interface RetrievalTrialRuntime {
  readonly trial: RetrievalFixtureTrial;
  readonly clock: FakeClock;
  readonly registry: MemoryCategoryRegistry;
  readonly store: SemanticTestStore;
  readonly authorizer: TestAuthorizer;
  readonly baseProvider: EmbeddingProvider;
  readonly recording: ReturnType<typeof createRecordingProvider>;
  readonly client: ReturnType<typeof createMemoryClient>;
  readonly receiptToFixtureId: ReadonlyMap<string, string>;
  readonly fixtureIds: readonly string[];
  readonly vectorsByFixtureId: Map<string, readonly number[]>;
}

export async function setupRetrievalTrial(
  fixture: RetrievalFixture,
  trial: RetrievalFixtureTrial,
  options: { readonly indexVectors?: boolean } = {},
): Promise<RetrievalTrialRuntime> {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = createFixtureRegistry();
  const store = new SemanticTestStore();
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch, undefined, trial.subject),
  });
  const baseProvider = createDeterministicEmbeddingProvider({
    dimensions: fixture.provider.dimensions,
    model: fixture.provider.model,
    modelVersion: fixture.provider.modelVersion,
    concepts: fixture.provider.concepts,
  });
  const recording = createRecordingProvider(baseProvider);
  const identity = identityFor(actors.dispatch, trial.subject, {
    scope: trial.scope,
    agentId: "dispatch",
  });
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity,
    retrieval: {
      provider: recording.provider,
      fieldPolicyVersion: fixture.fieldPolicyVersion,
      minSimilarity: fixture.minSimilarity,
    },
  });
  const receiptToFixtureId = new Map<string, string>();
  const fixtureIds: string[] = [];
  const vectorsByFixtureId = new Map<string, readonly number[]>();
  for (const record of trial.records) {
    const receipt = await client.remember(
      { category: record.category, key: record.key },
      record.value,
      fixtureSource(record.sourceId ?? record.id),
      `seed:${trial.id}:${record.id}`,
    );
    receiptToFixtureId.set(receipt.id, record.id);
    fixtureIds.push(record.id);
    const fields = fixture.searchableFields[record.category]?.[record.key] ?? [];
    const text = searchableStrings(record.value, fields).join(" ").trim();
    const [vector] = await baseProvider.encodeDocuments([text]);
    if (!vector) throw new Error(`Missing fixture vector for ${record.id}`);
    vectorsByFixtureId.set(record.id, vector.values);
    if (options.indexVectors !== false) store.setVector(receipt.id, vector.values);
  }
  return {
    trial,
    clock,
    registry,
    store,
    authorizer,
    baseProvider,
    recording,
    client,
    receiptToFixtureId,
    fixtureIds,
    vectorsByFixtureId,
  };
}

export function recallIds(
  page: RecallPage,
  receiptToFixtureId: ReadonlyMap<string, string>,
): readonly string[] {
  return page.items.map((item) => receiptToFixtureId.get(item.id) ?? `unknown:${item.id}`);
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[index] ?? 0;
}

export async function evaluateRetrievalFixture(
  fixture: RetrievalFixture,
  k = RETRIEVAL_EVAL_K,
): Promise<RetrievalEvaluationReport> {
  const cases: RetrievalEvalCase[] = [];
  const latencies: Record<RetrievalMode, number[]> = {
    lexical: [],
    semantic: [],
    hybrid: [],
  };
  const embeddingCalls: Record<RetrievalMode, number> = {
    lexical: 0,
    semantic: 0,
    hybrid: 0,
  };
  const embeddingChars: Record<RetrievalMode, number> = {
    lexical: 0,
    semantic: 0,
    hybrid: 0,
  };

  for (const trial of fixture.trials) {
    const runtime = await setupRetrievalTrial(fixture, trial);
    for (const query of trial.queries) {
      for (const mode of MODES) {
        runtime.recording.queryCalls.length = 0;
        const started = performance.now();
        const page = await runtime.client.recall({
          text: query.text,
          mode,
          limit: k,
        });
        latencies[mode].push(performance.now() - started);
        embeddingCalls[mode] += runtime.recording.queryCalls.length;
        embeddingChars[mode] += runtime.recording.queryCalls.reduce(
          (sum, text) => sum + text.length,
          0,
        );
        const returnedIds = recallIds(page, runtime.receiptToFixtureId);
        const grade = gradeRetrievalQuery({
          expectedIds: query.expectedIds,
          returnedIds,
          allowedIds: runtime.fixtureIds,
        });
        cases.push({
          trialId: trial.id,
          queryId: query.id,
          kind: query.kind,
          mode,
          expectedIds: [...query.expectedIds],
          returnedIds,
          grade,
        });
      }
    }
  }

  const modes = {} as Record<RetrievalMode, RetrievalModeMetrics>;
  for (const mode of MODES) {
    const modeCases = cases.filter((entry) => entry.mode === mode);
    let totalExpected = 0;
    let totalReturned = 0;
    let totalCorrect = 0;
    let noMatchQueries = 0;
    let noMatchFalsePositives = 0;
    let paraphraseQueries = 0;
    let paraphraseExpected = 0;
    let paraphraseCorrect = 0;
    for (const entry of modeCases) {
      const expectedSize = entry.expectedIds.length;
      const returnedSize = entry.returnedIds.length;
      const correctSize = entry.grade.correctIds.length;
      totalExpected += expectedSize;
      totalReturned += returnedSize;
      totalCorrect += correctSize;
      if (expectedSize === 0) {
        noMatchQueries += 1;
        if (entry.grade.noMatchFalsePositive) noMatchFalsePositives += 1;
      }
      if (entry.kind === "paraphrase") {
        paraphraseQueries += 1;
        paraphraseExpected += expectedSize;
        paraphraseCorrect += correctSize;
      }
    }
    modes[mode] = {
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
      embeddingQueryCalls: embeddingCalls[mode],
      embeddingQueryChars: embeddingChars[mode],
      p95LatencyMs: percentile95(latencies[mode]),
    };
  }
  return {
    fixtureVersion: fixture.version,
    k,
    provider: fixture.provider,
    modes,
    cases,
  };
}

