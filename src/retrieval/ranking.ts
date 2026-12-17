import type { RetrievalMode, SemanticCandidate } from "../contracts/embeddings.js";
import type { RecallKeyTarget, RecallReasonCode, MemoryRecord, TokenEstimator } from "../contracts/types.js";
import type { SearchableFieldPolicy } from "../contracts/store.js";
import { MemoryValidationError } from "../contracts/errors.js";
import { canonicalJson } from "../validation/canonical.js";
import { extractDistinctTerms, matchedTermCount } from "./text.js";

export const RECIPROCAL_RANK_CONSTANT = 60;

export interface RankingCategoryBudget {
  readonly maxEntries: number;
  readonly maxTokens: number;
}

export interface RankAndPackOptions {
  readonly candidates: readonly MemoryRecord[];
  readonly explicitKeys?: readonly RecallKeyTarget[];
  readonly text?: string;
  readonly searchableFields: SearchableFieldPolicy;
  readonly tokenEstimator: TokenEstimator;
  readonly maxEntries: number;
  readonly maxTokens: number;
  readonly categoryBudgetFor: (record: MemoryRecord) => RankingCategoryBudget;
  readonly candidatesTruncated?: boolean;
  readonly mode?: RetrievalMode;
  readonly semanticCandidates?: readonly SemanticCandidate[];
}

export interface RankedMemoryEntry {
  readonly record: MemoryRecord;
  readonly reasonCode: RecallReasonCode;
  readonly matchedTerms: number;
  readonly formatted: string;
  readonly estimatedTokens: number;
}

export interface RankAndPackResult {
  readonly entries: readonly RankedMemoryEntry[];
  readonly formatted: string;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export function formatRecallEntry(record: MemoryRecord): string {
  return `memory ${record.category}@${record.categoryVersion} ${record.key} [g${record.generation}.r${record.revision}]: ${canonicalJson(record.value)}`;
}

function estimateTokens(estimator: TokenEstimator, text: string, label: string): number {
  const value = estimator(text);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new MemoryValidationError("Invalid token estimator", [
      `${label}: token estimator must return a finite non-negative number`,
    ]);
  }
  return value;
}

function assertBudget(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new MemoryValidationError("Invalid recall budget", [
      `${label}: must be a finite non-negative number`,
    ]);
  }
}

function logicalKey(record: MemoryRecord): string {
  return canonicalJson([
    record.scope.tenantId,
    record.scope.projectId,
    record.scope.environment,
    record.scope.namespace,
    record.subject.type,
    record.subject.id,
    record.category,
    record.key,
  ]);
}

function explicitTargetKey(target: RecallKeyTarget): string {
  return canonicalJson([target.categoryId, target.key]);
}

function recordedMs(record: MemoryRecord): number {
  return Date.parse(record.recordedAt);
}

function compareRecencyThenId(left: MemoryRecord, right: MemoryRecord): number {
  const leftTime = recordedMs(left);
  const rightTime = recordedMs(right);
  if (leftTime !== rightTime) return rightTime - leftTime;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function preferRecord(left: MemoryRecord, right: MemoryRecord): boolean {
  if (left.generation !== right.generation) return left.generation > right.generation;
  if (left.revision !== right.revision) return left.revision > right.revision;
  const compared = compareRecencyThenId(left, right);
  return compared < 0;
}

interface PoolEntry {
  record: MemoryRecord;
  similarity?: number;
}

function reasonCodeFor(entry: {
  explicit: boolean;
  lexical: boolean;
  semantic: boolean;
}): RecallReasonCode {
  if (entry.explicit) {
    if (entry.lexical && entry.semantic) return "explicit-key+lexical+semantic";
    if (entry.lexical) return "explicit-key+lexical";
    if (entry.semantic) return "explicit-key+semantic";
    return "explicit-key";
  }
  if (entry.lexical && entry.semantic) return "lexical+semantic";
  if (entry.semantic) return "semantic-match";
  return "lexical-match";
}

/** Reciprocal rank fusion scores: 1/(60 + rank), ranks start at 1. */
export function reciprocalRankFusion(
  lists: readonly (readonly MemoryRecord[])[],
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const record of list) {
      const key = record.id;
      if (seen.has(key)) continue;
      seen.add(key);
      rank += 1;
      scores.set(key, (scores.get(key) ?? 0) + 1 / (RECIPROCAL_RANK_CONSTANT + rank));
    }
  }
  return scores;
}

export function rankAndPack(options: RankAndPackOptions): RankAndPackResult {
  assertBudget(options.maxEntries, "maxEntries");
  assertBudget(options.maxTokens, "maxTokens");
  if (!Number.isInteger(options.maxEntries)) {
    throw new MemoryValidationError("Invalid recall budget", [
      "maxEntries: must be an integer",
    ]);
  }
  const mode: RetrievalMode = options.mode ?? "lexical";
  const explicit = new Set((options.explicitKeys ?? []).map(explicitTargetKey));
  const terms = extractDistinctTerms(options.text ?? "");
  const lexicalActive = mode === "lexical" || mode === "hybrid";
  const semanticActive = mode === "semantic" || mode === "hybrid";

  const pool = new Map<string, PoolEntry>();
  const addCandidate = (record: MemoryRecord, similarity?: number): void => {
    if (similarity !== undefined && !Number.isFinite(similarity)) {
      throw new MemoryValidationError("Invalid semantic candidate", [
        "similarity: must be finite",
      ]);
    }
    const key = logicalKey(record);
    const existing = pool.get(key);
    if (!existing) {
      pool.set(key, {
        record,
        ...(semanticActive && similarity !== undefined ? { similarity } : {}),
      });
      return;
    }
    const keepNew = preferRecord(record, existing.record);
    const existingSimilarity = existing.similarity;
    const nextSimilarity =
      semanticActive && similarity !== undefined
        ? existingSimilarity === undefined
          ? similarity
          : Math.max(existingSimilarity, similarity)
        : existingSimilarity;
    pool.set(key, {
      record: keepNew ? record : existing.record,
      ...(nextSimilarity !== undefined ? { similarity: nextSimilarity } : {}),
    });
  };
  for (const record of options.candidates) addCandidate(record);
  if (semanticActive) {
    for (const candidate of options.semanticCandidates ?? []) {
      addCandidate(candidate.record, candidate.similarity);
    }
  }

  interface RankedCandidate {
    record: MemoryRecord;
    key: string;
    explicit: boolean;
    lexical: boolean;
    semantic: boolean;
    matchedTerms: number;
    similarity: number;
    reasonCode: RecallReasonCode;
  }

  const ranked: RankedCandidate[] = [];
  for (const [key, entry] of pool) {
    const record = entry.record;
    const isExplicit = explicit.has(
      explicitTargetKey({ categoryId: record.category, key: record.key }),
    );
    const fields = options.searchableFields[record.category]?.[record.key] ?? [];
    const matchedTerms = lexicalActive
      ? matchedTermCount(record.value, fields, terms)
      : 0;
    const lexical = lexicalActive && terms.length > 0 && matchedTerms > 0;
    const semantic = semanticActive && entry.similarity !== undefined;
    if (!isExplicit && !lexical && !semantic) continue;
    ranked.push({
      record,
      key,
      explicit: isExplicit,
      lexical,
      semantic,
      matchedTerms,
      similarity: semantic ? entry.similarity! : 0,
      reasonCode: reasonCodeFor({ explicit: isExplicit, lexical, semantic }),
    });
  }

  // Hybrid fusion uses bounded lexical and semantic lists ranked independently.
  let rrf = new Map<string, number>();
  if (mode === "hybrid") {
    const lexicalList = ranked
      .filter((entry) => entry.lexical)
      .sort((left, right) => {
        if (left.matchedTerms !== right.matchedTerms) {
          return right.matchedTerms - left.matchedTerms;
        }
        return compareRecencyThenId(left.record, right.record);
      })
      .map((entry) => entry.record);
    const semanticList = ranked
      .filter((entry) => entry.semantic)
      .sort((left, right) => {
        if (left.similarity !== right.similarity) return right.similarity - left.similarity;
        return compareRecencyThenId(left.record, right.record);
      })
      .map((entry) => entry.record);
    rrf = reciprocalRankFusion([lexicalList, semanticList]);
  }

  ranked.sort((left, right) => {
    if (left.explicit !== right.explicit) return left.explicit ? -1 : 1;
    if (left.explicit) {
      if (left.matchedTerms !== right.matchedTerms) {
        return right.matchedTerms - left.matchedTerms;
      }
      if (left.similarity !== right.similarity) return right.similarity - left.similarity;
      return compareRecencyThenId(left.record, right.record);
    }
    if (mode === "hybrid") {
      const leftScore = rrf.get(left.record.id) ?? 0;
      const rightScore = rrf.get(right.record.id) ?? 0;
      if (leftScore !== rightScore) return rightScore - leftScore;
      return compareRecencyThenId(left.record, right.record);
    }
    if (mode === "semantic") {
      if (left.similarity !== right.similarity) return right.similarity - left.similarity;
      return compareRecencyThenId(left.record, right.record);
    }
    if (left.matchedTerms !== right.matchedTerms) {
      return right.matchedTerms - left.matchedTerms;
    }
    return compareRecencyThenId(left.record, right.record);
  });

  const seen = new Set<string>();
  const uniqueRanked = ranked.filter((entry) => {
    if (seen.has(entry.key)) return false;
    seen.add(entry.key);
    return true;
  });

  const entries: RankedMemoryEntry[] = [];
  const formattedEntries: string[] = [];
  const categoryEntries = new Map<
    string,
    { count: number; formatted: string; tokens: number }
  >();
  let truncated = options.candidatesTruncated === true;

  for (const rankedEntry of uniqueRanked) {
    if (entries.length >= options.maxEntries) {
      truncated = true;
      break;
    }
    const categoryKey = canonicalJson([
      rankedEntry.record.category,
      rankedEntry.record.categoryVersion,
    ]);
    const budget = options.categoryBudgetFor(rankedEntry.record);
    assertBudget(budget.maxEntries, "category.maxEntries");
    assertBudget(budget.maxTokens, "category.maxTokens");
    const state = categoryEntries.get(categoryKey) ?? {
      count: 0,
      formatted: "",
      tokens: 0,
    };
    if (state.count >= budget.maxEntries) {
      truncated = true;
      continue;
    }

    const formatted = formatRecallEntry(rankedEntry.record);
    const entryTokens = estimateTokens(
      options.tokenEstimator,
      formatted,
      "entry",
    );

    const nextCategoryFormatted =
      state.formatted.length === 0 ? formatted : `${state.formatted}\n${formatted}`;
    const nextCategoryTokens = estimateTokens(
      options.tokenEstimator,
      nextCategoryFormatted,
      "category",
    );
    if (nextCategoryTokens > budget.maxTokens) {
      truncated = true;
      continue;
    }

    const nextPageFormatted =
      formattedEntries.length === 0 ? formatted : `${formattedEntries.join("\n")}\n${formatted}`;
    const nextPageTokens = estimateTokens(options.tokenEstimator, nextPageFormatted, "page");
    if (nextPageTokens > options.maxTokens) {
      truncated = true;
      continue;
    }

    entries.push({
      record: structuredClone(rankedEntry.record),
      reasonCode: rankedEntry.reasonCode,
      matchedTerms: rankedEntry.matchedTerms,
      formatted,
      estimatedTokens: entryTokens,
    });
    formattedEntries.push(formatted);
    categoryEntries.set(categoryKey, {
      count: state.count + 1,
      formatted: nextCategoryFormatted,
      tokens: nextCategoryTokens,
    });
  }

  const formatted = formattedEntries.join("\n");
  const estimatedTokens =
    formatted.length === 0
      ? 0
      : estimateTokens(options.tokenEstimator, formatted, "page");
  return { entries, formatted, estimatedTokens, truncated };
}
