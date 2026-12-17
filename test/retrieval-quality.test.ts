import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryRetrievalError } from "../src/index.js";
import {
  evaluateRetrievalFixture,
  gradeRetrievalQuery,
  recallIds,
  RETRIEVAL_EVAL_K,
  setupRetrievalTrial,
  validateRetrievalFixture,
  type RetrievalFixture,
} from "./support/retrieval-eval.js";

function loadFixture(): RetrievalFixture {
  const text = readFileSync(
    new URL("../evals/retrieval-paraphrase.json", import.meta.url),
    "utf8",
  );
  return JSON.parse(text) as RetrievalFixture;
}

describe("MEM-26/MEM-38 synthetic paraphrase retrieval fixture and quality report", () => {
  it("validates the versioned fixture and rejects missing expectations, duplicate IDs and cross-trial reuse", () => {
    const fixture = loadFixture();
    expect(validateRetrievalFixture(fixture)).toEqual([]);

    const missingExpectation = structuredClone(fixture) as unknown as {
      trials: Array<{ queries: Array<Record<string, unknown>> }>;
    };
    delete missingExpectation.trials[0]!.queries[0]!.expectedIds;
    expect(validateRetrievalFixture(missingExpectation).join(" ")).toMatch(
      /expectedIds/,
    );

    const duplicateRecord = structuredClone(fixture) as unknown as {
      trials: Array<{ records: Array<Record<string, unknown>> }>;
    };
    duplicateRecord.trials[1]!.records[0]!.id = duplicateRecord.trials[0]!.records[0]!.id;
    expect(validateRetrievalFixture(duplicateRecord).join(" ")).toMatch(
      /duplicate or cross-trial reused record id/,
    );

    const duplicateQuery = structuredClone(fixture) as unknown as {
      trials: Array<{ queries: Array<Record<string, unknown>> }>;
    };
    duplicateQuery.trials[1]!.queries[0]!.id = duplicateQuery.trials[0]!.queries[0]!.id;
    expect(validateRetrievalFixture(duplicateQuery).join(" ")).toMatch(
      /duplicate query id/,
    );

    const crossTrialExpectation = structuredClone(fixture) as unknown as {
      trials: Array<{ queries: Array<Record<string, unknown>> }>;
    };
    crossTrialExpectation.trials[0]!.queries[0]!.expectedIds = ["slot-c43"];
    expect(validateRetrievalFixture(crossTrialExpectation).join(" ")).toMatch(
      /is not a record in trial/,
    );

    const noNegativeControl = structuredClone(fixture) as unknown as {
      trials: Array<{ queries: Array<Record<string, unknown>> }>;
    };
    noNegativeControl.trials[0]!.queries[0]!.expectedIds = ["slot-c42"];
    noNegativeControl.trials[0]!.queries[4]!.expectedIds = ["slot-c42"];
    expect(validateRetrievalFixture(noNegativeControl).join(" ")).toMatch(
      /negative control/,
    );
  });

  it("fails a grade when a forbidden ID is returned or expected", () => {
    const fixture = loadFixture();
    const trial = fixture.trials[0]!;
    const query = trial.queries[0]!;
    const allowed = trial.records.map((record) => record.id);
    const passing = gradeRetrievalQuery({
      expectedIds: query.expectedIds,
      returnedIds: query.expectedIds,
      allowedIds: allowed,
    });
    expect(passing.passed).toBe(true);
    expect(passing.precision).toBe(1);
    expect(passing.recall).toBe(1);

    const forbidden = gradeRetrievalQuery({
      expectedIds: query.expectedIds,
      returnedIds: [...query.expectedIds, "slot-c43"],
      allowedIds: allowed,
    });
    expect(forbidden.passed).toBe(false);
    expect(forbidden.unauthorizedIds).toEqual(["slot-c43"]);

    const wrongSubject = [
      ...query.expectedIds,
      ...fixture.trials[1]!.records.map((record) => record.id),
    ];
    const failingFixture = JSON.parse(JSON.stringify(fixture)) as RetrievalFixture;
    (failingFixture.trials[0]!.queries[0] as { expectedIds: string[] }).expectedIds =
      wrongSubject;
    expect(validateRetrievalFixture(failingFixture).join(" ")).toMatch(
      /is not a record in trial/,
    );
    expect(
      gradeRetrievalQuery({
        expectedIds: wrongSubject,
        returnedIds: query.expectedIds,
        allowedIds: allowed,
      }).passed,
    ).toBe(false);
  });

  it("reports paraphrase recall, precision, no-match false positives and cost versus lexical", async () => {
    const fixture = loadFixture();
    const report = await evaluateRetrievalFixture(fixture, RETRIEVAL_EVAL_K);
    console.log(
      JSON.stringify(
        {
          fixture: report.fixtureVersion,
          k: report.k,
          provider: report.provider,
          modes: report.modes,
        },
        null,
        2,
      ),
    );
    expect(report.modes.semantic.paraphraseQueries).toBeGreaterThan(0);
    expect(report.modes.semantic.paraphraseRecall ?? 0).toBeGreaterThan(
      report.modes.lexical.paraphraseRecall ?? 0,
    );
    expect(report.modes.hybrid.paraphraseRecall ?? 0).toBeGreaterThan(
      report.modes.lexical.paraphraseRecall ?? 0,
    );
    expect(report.modes.semantic.paraphraseRecall).toBe(1);
    expect(report.modes.hybrid.paraphraseRecall).toBe(1);
    expect(report.modes.lexical.noMatchFalsePositives).toBe(0);
    expect(report.modes.semantic.noMatchFalsePositives).toBe(0);
    expect(report.modes.hybrid.noMatchFalsePositives).toBe(0);
    expect(report.modes.semantic.microPrecision ?? 0).toBeGreaterThanOrEqual(
      report.modes.lexical.microPrecision ?? 1,
    );
    expect(report.modes.lexical.embeddingQueryCalls).toBe(0);
    expect(report.modes.lexical.embeddingQueryChars).toBe(0);
    expect(report.modes.semantic.embeddingQueryCalls).toBeGreaterThan(0);
    expect(report.modes.hybrid.embeddingQueryCalls).toBeGreaterThan(0);
    expect(report.modes.semantic.p95LatencyMs).toBeGreaterThanOrEqual(0);
    expect(report.modes.lexical.p95LatencyMs).toBeGreaterThanOrEqual(0);

    for (const entry of report.cases) {
      expect(entry.grade.unauthorizedIds).toEqual([]);
      if (entry.mode !== "lexical") expect(entry.grade.passed).toBe(true);
    }
  });

  it("replays unavailable providers, revoked permissions, hidden records and delayed index updates", async () => {
    const fixture = loadFixture();
    const trial = fixture.trials[0]!;
    const runtime = await setupRetrievalTrial(fixture, trial);
    const query = trial.queries[0]!;
    const paraphrase = runtime.client.recall({ text: query.text, mode: "semantic" });
    expect(recallIds(await paraphrase, runtime.receiptToFixtureId)).toEqual(
      query.expectedIds,
    );

    // Delayed index update: the live record exists and lexical recall finds it,
    // while semantic recall has no vector until indexing catches up.
    const slotId = [...runtime.receiptToFixtureId.entries()].find(
      ([, fixtureId]) => fixtureId === "slot-c42",
    )![0];
    const storedVector = runtime.store.vectors.get(slotId);
    runtime.store.vectors.delete(slotId);
    expect(
      recallIds(
        await runtime.client.recall({ text: "friday afternoon", mode: "lexical" }),
        runtime.receiptToFixtureId,
      ),
    ).toEqual(["slot-c42"]);
    expect(
      recallIds(
        await runtime.client.recall({ text: query.text, mode: "semantic" }),
        runtime.receiptToFixtureId,
      ),
    ).toEqual([]);
    runtime.store.vectors.set(slotId, storedVector!);
    expect(
      recallIds(
        await runtime.client.recall({ text: query.text, mode: "semantic" }),
        runtime.receiptToFixtureId,
      ),
    ).toEqual(["slot-c42"]);

    // Revoked category permission removes results without a provider call.
    runtime.authorizer.removeRules(
      (rule) => rule.categoryId === "communication-preferences",
    );
    runtime.recording.queryCalls.length = 0;
    const revokedQuery = trial.queries[1]!;
    expect(
      (
        await runtime.client.recall({
          text: revokedQuery.text,
          mode: "semantic",
          categories: ["communication-preferences"],
        })
      ).items,
    ).toEqual([]);
    expect(runtime.recording.queryCalls).toEqual([]);

    // Unavailable provider fails required semantic recall explicitly.
    runtime.recording.queryImpl = async () => {
      throw new MemoryRetrievalError("provider_unavailable");
    };
    await expect(
      runtime.client.recall({ text: query.text, mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "provider_unavailable" });
    runtime.recording.queryImpl = undefined;

    // Forgotten records disappear from semantic recall immediately.
    const page = await runtime.client.recall({ text: query.text, mode: "semantic" });
    expect(recallIds(page, runtime.receiptToFixtureId)).toEqual(["slot-c42"]);
    await runtime.client.forget(slotId, { generation: 1, revision: 1 }, "op-forget");
    expect(
      (await runtime.client.recall({ text: query.text, mode: "semantic" })).items,
    ).toEqual([]);
  });
});
