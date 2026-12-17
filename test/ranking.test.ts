import { describe, expect, it } from "vitest";
import type { MemoryRecord, RecallKeyTarget } from "../src/index.js";
import { rankAndPack, reciprocalRankFusion } from "../src/retrieval/ranking.js";

const scope = {
  tenantId: "north",
  projectId: "operations",
  environment: "test",
  namespace: "field",
};

function record(
  id: string,
  key: string,
  value: unknown,
  recordedAt: string,
  category = "appointment-preferences",
): MemoryRecord {
  return {
    id,
    scope,
    subject: { type: "customer", id: "c42" },
    category,
    categoryVersion: 1,
    key,
    generation: 1,
    revision: 1,
    value,
    source: { type: "conversation-event", id: `evt-${id}` },
    actor: { kind: "user", id: "employee-7" },
    recordedAt,
    validFrom: recordedAt,
    expiresAt: "2027-03-13T09:00:00Z",
  };
}

const fields = {
  "appointment-preferences": { "preferred-slot": ["weekday", "period", "timeZone"] },
};

const flatBudget = () => ({ maxEntries: 10, maxTokens: 10000 });
const estimate = (text: string) => text.length;

describe("MEM-15 pure ranking and packing", () => {
  const friday = record("mem_friday", "preferred-slot", {
    weekday: "friday",
    period: "morning",
    timeZone: "Africa/Johannesburg",
  }, "2026-12-13T10:00:00Z");
  const language = record(
    "mem_language",
    "preferred-language",
    { language: "English" },
    "2026-12-13T09:00:00Z",
    "communication-preferences",
  );

  it("never returns unrelated records on a miss", () => {
    const result = rankAndPack({
      candidates: [friday, language],
      text: "missing-term",
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(result.entries).toEqual([]);
    expect(result.formatted).toBe("");
    expect(result.estimatedTokens).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("returns no results for empty text unless a key is explicitly requested", () => {
    const empty = rankAndPack({
      candidates: [friday],
      text: "   ",
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(empty.entries).toEqual([]);

    const explicit = rankAndPack({
      candidates: [friday],
      explicitKeys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(explicit.entries).toHaveLength(1);
    expect(explicit.entries[0]?.reasonCode).toBe("explicit-key");
  });

  it("orders explicit keys before weaker matches, then matched terms, recency and stable ID", () => {
    const older = record("mem_a", "secondary-slot", {
      weekday: "thursday",
      period: "morning",
      timeZone: "UTC",
    }, "2026-12-12T10:00:00Z");
    const newer = record("mem_b", "preferred-slot", {
      weekday: "friday",
      period: "morning",
      timeZone: "UTC",
    }, "2026-12-13T10:00:00Z");
    const allFields = {
      "appointment-preferences": {
        "preferred-slot": ["weekday", "period", "timeZone"],
        "secondary-slot": ["weekday", "period", "timeZone"],
      },
    };
    const explicitKey: RecallKeyTarget = {
      categoryId: "appointment-preferences",
      key: "preferred-slot",
    };
    const result = rankAndPack({
      candidates: [older, newer, language],
      explicitKeys: [explicitKey],
      text: "morning",
      searchableFields: allFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(result.entries.map((entry) => entry.record.id)).toEqual(["mem_b", "mem_a"]);
    expect(result.entries[0]?.reasonCode).toBe("explicit-key+lexical");
    expect(result.entries[1]?.reasonCode).toBe("lexical-match");

    const lexicalOnly = rankAndPack({
      candidates: [older, newer],
      text: "morning",
      searchableFields: allFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(lexicalOnly.entries.map((entry) => entry.record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("is stable across insertion order and duplicate terms", () => {
    const first = rankAndPack({
      candidates: [friday, language],
      text: "morning morning MORING",
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    const reversed = rankAndPack({
      candidates: [language, friday],
      text: "morning morning MORING",
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(first).toEqual(reversed);
    expect(first.entries).toHaveLength(1);
  });

  it("normalizes non-ASCII case consistently", () => {
    const cafe = record("mem_cafe", "preferred-slot", {
      weekday: "friday",
      period: "morning",
      timeZone: "Europe/Paris",
      label: "Café",
    } as never, "2026-12-13T10:00:00Z");
    const result = rankAndPack({
      candidates: [cafe],
      text: "CAFÉ",
      searchableFields: { "appointment-preferences": { "preferred-slot": ["label"] } },
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(result.entries).toHaveLength(1);
  });

  it("skips oversized entries without slicing values and respects budgets", () => {
    const large = record("mem_large", "large-slot", {
      weekday: "thursday",
      period: "morning",
      timeZone: "Africa/Johannesburg",
      note: "x".repeat(200),
    }, "2026-12-14T10:00:00Z");
    const small = record("mem_small", "small-slot", {
      weekday: "friday",
      period: "morning",
      timeZone: "UTC",
    }, "2026-12-13T10:00:00Z");
    const budgetFields = {
      "appointment-preferences": {
        "large-slot": ["weekday", "period", "timeZone"],
        "small-slot": ["weekday", "period", "timeZone"],
      },
    };
    const oneEntryBudget = (text: string) => Math.ceil(text.length / 1);
    const result = rankAndPack({
      candidates: [large, small],
      text: "morning",
      searchableFields: budgetFields,
      tokenEstimator: oneEntryBudget,
      maxEntries: 10,
      maxTokens: 220,
      categoryBudgetFor: flatBudget,
    });
    expect(result.entries.map((entry) => entry.record.id)).toEqual(["mem_small"]);
    expect(result.truncated).toBe(true);
    expect(result.formatted).toBe(result.entries[0]?.formatted);
    expect(estimate(result.formatted)).toBeLessThanOrEqual(220);

    const zero = rankAndPack({
      candidates: [friday],
      text: "morning",
      searchableFields: fields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 0,
      categoryBudgetFor: flatBudget,
    });
    expect(zero.entries).toEqual([]);
    expect(zero.formatted).toBe("");
    expect(zero.estimatedTokens).toBe(0);
    expect(zero.truncated).toBe(true);
  });

  it("applies per-category and global entry limits", () => {
    const other = record("mem_other", "other-slot", {
      weekday: "thursday",
      period: "morning",
      timeZone: "UTC",
    }, "2026-12-13T11:00:00Z");
    const limitFields = {
      "appointment-preferences": {
        "preferred-slot": ["weekday", "period", "timeZone"],
        "other-slot": ["weekday", "period", "timeZone"],
      },
    };
    const globalLimited = rankAndPack({
      candidates: [friday, other],
      text: "morning",
      searchableFields: limitFields,
      tokenEstimator: estimate,
      maxEntries: 1,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
    });
    expect(globalLimited.entries).toHaveLength(1);
    expect(globalLimited.truncated).toBe(true);

    const categoryLimited = rankAndPack({
      candidates: [friday, other],
      text: "morning",
      searchableFields: limitFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: () => ({ maxEntries: 1, maxTokens: 10000 }),
    });
    expect(categoryLimited.entries).toHaveLength(1);
    expect(categoryLimited.truncated).toBe(true);
  });

  it("rejects invalid token estimator and budget values", () => {
    expect(() =>
      rankAndPack({
        candidates: [friday],
        text: "morning",
        searchableFields: fields,
        tokenEstimator: () => -1,
        maxEntries: 10,
        maxTokens: 100,
        categoryBudgetFor: flatBudget,
      }),
    ).toThrow(/token estimator/);
    expect(() =>
      rankAndPack({
        candidates: [friday],
        text: "morning",
        searchableFields: fields,
        tokenEstimator: estimate,
        maxEntries: -1,
        maxTokens: 100,
        categoryBudgetFor: flatBudget,
      }),
    ).toThrow(/budget/);
  });

  it("ranks semantic candidates by similarity and fuses hybrid lists with RRF deterministically", () => {
    const r1 = record("mem_r1", "preferred-slot", { weekday: "friday", period: "morning", timeZone: "UTC" }, "2026-12-13T10:00:00Z");
    const r2 = record("mem_r2", "secondary-slot", { weekday: "friday", period: "morning", timeZone: "UTC" }, "2026-12-13T09:00:00Z");
    const r3 = record("mem_r3", "tertiary-slot", { weekday: "friday", period: "afternoon", timeZone: "UTC" }, "2026-12-13T11:00:00Z");
    const r4 = record("mem_r4", "preferred-language", { language: "afternoon English" }, "2026-12-13T12:00:00Z", "communication-preferences");
    const rankingFields = {
      "appointment-preferences": {
        "preferred-slot": ["weekday", "period", "timeZone"],
        "secondary-slot": ["weekday", "period", "timeZone"],
        "tertiary-slot": ["weekday", "period", "timeZone"],
      },
      "communication-preferences": { "preferred-language": ["language"] },
    };
    const semantic = [
      { record: r1, similarity: 0.5 },
      { record: r3, similarity: 0.9 },
      { record: r1, similarity: 0.8 },
    ];
    const hybrid = rankAndPack({
      candidates: [r1, r2],
      explicitKeys: [{ categoryId: "communication-preferences", key: "preferred-language" }],
      text: "morning",
      searchableFields: rankingFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
      mode: "hybrid",
      semanticCandidates: [...semantic, { record: r4, similarity: 0.1 }],
    });
    expect(hybrid.entries.map((entry) => entry.record.id)).toEqual([
      "mem_r4",
      "mem_r1",
      "mem_r3",
      "mem_r2",
    ]);
    expect(hybrid.entries.map((entry) => entry.reasonCode)).toEqual([
      "explicit-key+semantic",
      "lexical+semantic",
      "semantic-match",
      "lexical-match",
    ]);
    expect(hybrid.entries).toHaveLength(4);

    const rrf = reciprocalRankFusion([[r1, r2], [r3, r1]]);
    expect(rrf.get("mem_r1")).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(rrf.get("mem_r2")).toBeCloseTo(1 / 62, 12);
    expect(rrf.get("mem_r3")).toBeCloseTo(1 / 61, 12);

    const semanticOnly = rankAndPack({
      candidates: [r1, r2],
      text: "morning",
      searchableFields: rankingFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 10000,
      categoryBudgetFor: flatBudget,
      mode: "semantic",
      semanticCandidates: [
        { record: r2, similarity: 0.6 },
        { record: r3, similarity: 0.9 },
      ],
    });
    expect(semanticOnly.entries.map((entry) => entry.record.id)).toEqual(["mem_r3", "mem_r2"]);
    expect(semanticOnly.entries.map((entry) => entry.reasonCode)).toEqual([
      "semantic-match",
      "semantic-match",
    ]);

    const zero = rankAndPack({
      candidates: [r1],
      text: "morning",
      searchableFields: rankingFields,
      tokenEstimator: estimate,
      maxEntries: 10,
      maxTokens: 0,
      categoryBudgetFor: flatBudget,
      mode: "semantic",
      semanticCandidates: [{ record: r1, similarity: 0.8 }],
    });
    expect(zero.entries).toEqual([]);
    expect(zero.truncated).toBe(true);
  });
});
