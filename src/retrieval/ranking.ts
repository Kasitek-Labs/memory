import type { RecallKeyTarget, RecallReasonCode, MemoryRecord, TokenEstimator } from "../contracts/types.js";
import type { SearchableFieldPolicy } from "../contracts/store.js";
import { MemoryValidationError } from "../contracts/errors.js";
import { canonicalJson } from "../validation/canonical.js";
import { extractDistinctTerms, matchedTermCount } from "./text.js";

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

export function rankAndPack(options: RankAndPackOptions): RankAndPackResult {
  assertBudget(options.maxEntries, "maxEntries");
  assertBudget(options.maxTokens, "maxTokens");
  if (!Number.isInteger(options.maxEntries)) {
    throw new MemoryValidationError("Invalid recall budget", [
      "maxEntries: must be an integer",
    ]);
  }
  const explicit = new Set((options.explicitKeys ?? []).map(explicitTargetKey));
  const terms = extractDistinctTerms(options.text ?? "");

  const ranked: Array<{
    record: MemoryRecord;
    explicit: boolean;
    matchedTerms: number;
    reasonCode: RecallReasonCode;
  }> = [];
  for (const record of options.candidates) {
    const isExplicit = explicit.has(explicitTargetKey({ categoryId: record.category, key: record.key }));
    const fields = options.searchableFields[record.category]?.[record.key] ?? [];
    const matchedTerms = matchedTermCount(record.value, fields, terms);
    const lexical = terms.length > 0 && matchedTerms > 0;
    if (!isExplicit && !lexical) continue;
    const reasonCode: RecallReasonCode =
      isExplicit && lexical
        ? "explicit-key+lexical"
        : isExplicit
          ? "explicit-key"
          : "lexical-match";
    ranked.push({ record, explicit: isExplicit, matchedTerms, reasonCode });
  }

  ranked.sort((left, right) => {
    if (left.explicit !== right.explicit) return left.explicit ? -1 : 1;
    if (left.matchedTerms !== right.matchedTerms) return right.matchedTerms - left.matchedTerms;
    const leftTime = Date.parse(left.record.recordedAt);
    const rightTime = Date.parse(right.record.recordedAt);
    if (leftTime !== rightTime) return rightTime - leftTime;
    return left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0;
  });

  const seen = new Set<string>();
  const uniqueRanked = ranked.filter((entry) => {
    const key = logicalKey(entry.record);
    if (seen.has(key)) return false;
    seen.add(key);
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
