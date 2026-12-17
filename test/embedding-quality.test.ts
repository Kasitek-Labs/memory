import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM release/evaluation script
import {
  parseCliArgs,
  resolveProviderConfiguration,
  runProviderQualityEvaluation,
} from "../scripts/embedding-quality.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("../evals/retrieval-paraphrase.json", import.meta.url), "utf8"),
);
const PGVECTOR_URL = process.env.MEMORY_TEST_PGVECTOR_URL;
const describePgvector = PGVECTOR_URL ? describe : describe.skip;

describe("MEM-38 provider retrieval quality evaluation", () => {
  it("blocks missing real-provider configuration without network work", () => {
    const parsed = parseCliArgs(
      ["--provider", "openai", "--model", "text-embedding-3-small", "--dimensions", "1536"],
      {},
    );
    const config = resolveProviderConfiguration(parsed, fixture);
    expect(config.blocked).toBe(true);
    expect(config.missing.join(" ")).toMatch(/OPENAI_API_KEY/);
    expect(config.missing.join(" ")).toMatch(/MEMORY_TEST_PGVECTOR_URL/);

    const empty = resolveProviderConfiguration(parseCliArgs([], {}), fixture);
    expect(empty.blocked).toBe(true);
    expect(empty.missing.join(" ")).toMatch(/provider/);
  });

  it("rejects invalid numeric configuration", () => {
    expect(() =>
      parseCliArgs(["--provider", "deterministic", "--dimensions", "0"], {}),
    ).toThrow(/dimensions/);
    expect(() =>
      parseCliArgs(["--provider", "deterministic", "--price-per-million-tokens", "-1"], {}),
    ).toThrow(/price-per-million-tokens/);
  });

  describePgvector("with pgvector", () => {
    it(
      "runs the frozen corpus with deterministic embeddings and passes predeclared gates",
      { timeout: 30_000 },
      async () => {
        const parsed = parseCliArgs(["--provider", "deterministic"], {
          MEMORY_TEST_PGVECTOR_URL: PGVECTOR_URL,
          MEMORY_EMBEDDING_PRICE_PER_MILLION_TOKENS: "0",
        });
        const config = resolveProviderConfiguration(parsed, fixture);
        expect(config.blocked).toBe(false);
        const report = await runProviderQualityEvaluation(config);
        expect(report.passed).toBe(true);
        expect(report.fixtureVersion).toBe("memory-retrieval-paraphrase-v1");
        expect(report.modes.lexical.paraphraseRecall).toBe(0);
        expect(report.modes.semantic.paraphraseRecall).toBe(1);
        expect(report.modes.hybrid.paraphraseRecall).toBe(1);
        expect(report.modes.semantic.noMatchFalsePositives).toBe(0);
        expect(report.modes.hybrid.noMatchFalsePositives).toBe(0);
        expect(report.modes.semantic.unauthorizedInclusions).toBe(0);
        expect(report.modes.semantic.staleInclusions).toBe(0);
        expect(report.modes.semantic.forgottenInclusions).toBe(0);
        expect(report.embeddingCost.estimatedUsd).toBe(0);
        expect(report.failureModes.map((entry: { id: string }) => entry.id)).toEqual([
          "provider-unavailable",
          "provider-unavailable-degraded-fallback",
          "revoked-permission",
          "delayed-index-update",
          "stale-correction",
          "forgotten-record",
        ]);
        expect(report.failureModes.every((entry: { passed: boolean }) => entry.passed)).toBe(true);
        expect(report.failureModeDegradedReads).toHaveLength(1);
        expect(report.degradedReads).toEqual([]);
        expect(
          report.cases.some(
            (entry: { returnedRevisions: Array<{ revision: string }> }) =>
              entry.returnedRevisions.some((revision) => /^g\d+\.r\d+$/.test(revision.revision)),
          ),
        ).toBe(true);
        expect(report.cases.every((entry: { mode: string; passed: boolean }) =>
          entry.mode === "lexical" || entry.passed
        )).toBe(true);
      },
    );
  });
});
