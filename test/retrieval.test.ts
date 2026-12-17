import { describe, expect, it } from "vitest";
import {
  MemoryNotFoundError,
  MemoryValidationError,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "../src/index.js";
import {
  FakeClock,
  TestAuthorizer,
  actors,
  createFixtureRegistry,
  customerAppointmentRules,
  fixtureSource,
  identityFor,
  preferredLanguageTarget,
  preferredSlotTarget,
  slotSchema,
  slotValue,
  subjects,
  teamConventionsCategory,
} from "./support/index.js";
import { createSpyStore } from "./support/spy.js";

function setup(options: { tokenEstimator?: (text: string) => number; maxTokens?: number; candidateWindow?: number } = {}) {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = createFixtureRegistry();
  const spy = createSpyStore(createInMemoryMemoryStore());
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const client = createMemoryClient({
    store: spy.store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
    ...(options.tokenEstimator ? { tokenEstimator: options.tokenEstimator } : {}),
    limits: {
      maxTokens: options.maxTokens ?? 512,
      ...(options.candidateWindow !== undefined
        ? { candidateWindow: options.candidateWindow }
        : {}),
    },
  });
  return { clock, registry, spy, authorizer, client };
}

describe("MEM-15 client recall integration", () => {
  it("runs the worked fixture without leaking unauthorized higher-scoring matches", async () => {
    const { clock, registry, spy, client } = setup({ candidateWindow: 1 });
    await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    await client.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );

    const otherAuthorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.unrelated, undefined, subjects.customer43),
    });
    const c43Client = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer: otherAuthorizer,
      identity: identityFor(actors.unrelated, subjects.customer43),
    });
    await c43Client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-c43"),
      "op-c43",
    );

    const recall = await client.recall({
      keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
      text: "morning",
    });
    expect(recall.items).toHaveLength(1);
    expect(recall.items[0]).toMatchObject({
      category: "appointment-preferences",
      key: "preferred-slot",
      reasonCode: "explicit-key+lexical",
      value: slotValue("friday", "morning"),
    });
    expect(recall.formatted).toContain("friday");
    expect(recall.formatted).not.toContain("thursday");

    // c43 would have matched both terms (higher score) but is not authorized.
    const hiddenTopMatch = await client.recall({ text: "thursday morning" });
    expect(hiddenTopMatch.items).toHaveLength(1);
    expect(hiddenTopMatch.items[0]?.value).toEqual(slotValue("friday", "morning"));
    expect(hiddenTopMatch.formatted).not.toContain("thursday");
  });

  it("keeps empty text empty unless a key is explicit and hides corrected values from lexical recall", async () => {
    const { client } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    expect((await client.recall({ text: "   " })).items).toEqual([]);
    expect(
      (await client.recall({ keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }] }))
        .items,
    ).toHaveLength(1);

    await client.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "evening"),
      fixtureSource("evt-2"),
      "op-2",
    );
    expect((await client.recall({ text: "morning" })).items).toEqual([]);
    const explicit = await client.recall({
      keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
    });
    expect(explicit.items).toHaveLength(1);
    expect(explicit.items[0]?.value).toEqual(slotValue("friday", "evening"));
    expect(explicit.items[0]?.reasonCode).toBe("explicit-key");
  });

  it("reports budgets, truncation and oversized entries with a pluggable estimator", async () => {
    const estimator = (text: string) => Math.ceil(text.length / 10);
    const { client, clock } = setup({ tokenEstimator: estimator });
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    clock.advance(1000);
    await client.remember(
      preferredLanguageTarget,
      { language: `morning ${"x".repeat(56)}` },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    void created;
    const unlimited = await client.recall({ text: "morning" });
    expect(unlimited.items).toHaveLength(2);
    const appointmentEntry = unlimited.items.find(
      (item) => item.category === "appointment-preferences",
    )!;
    const languageEntry = unlimited.items.find(
      (item) => item.category === "communication-preferences",
    )!;
    expect(languageEntry.estimatedTokens).toBeGreaterThan(appointmentEntry.estimatedTokens);

    const budget = appointmentEntry.estimatedTokens;
    const smallBudget = await client.recall({ text: "morning", maxTokens: budget });
    expect(smallBudget.items).toHaveLength(1);
    expect(smallBudget.items[0]?.category).toBe("appointment-preferences");
    expect(smallBudget.truncated).toBe(true);
    expect(estimator(smallBudget.formatted)).toBeLessThanOrEqual(budget);
    expect(smallBudget.formatted).toBe(smallBudget.items[0]?.formatted);

    const zero = await client.recall({ text: "morning", maxTokens: 0 });
    expect(zero.items).toEqual([]);
    expect(zero.formatted).toBe("");
    expect(zero.estimatedTokens).toBe(0);
    expect(zero.truncated).toBe(true);

    const limited = await client.recall({ text: "morning", limit: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  it("normalizes non-ASCII search text", async () => {
    const { client } = setup();
    await client.remember(
      preferredLanguageTarget,
      { language: "Café" },
      fixtureSource("evt-1"),
      "op-1",
    );
    const result = await client.recall({ text: "CAFÉ" });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.key).toBe("preferred-language");
  });

  it("fences records expired by a shortened policy window permanently", async () => {
    const { client, clock, authorizer } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    clock.advanceDays(5);
    authorizer.removeRules((rule) => rule.actor.id === "employee-7");
    authorizer.addRule({
      actor: actors.dispatch,
      subject: subjects.customer42,
      categoryId: "appointment-preferences",
      version: 1,
      operations: [
        "remember",
        "correct",
        "forget",
        "recall",
        "inspect",
        "list",
        "inspect-deletion",
      ],
      retentionDays: 3,
      sourceVisible: true,
    });
    await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect((await client.recall({ text: "morning" })).items).toEqual([]);
    expect((await client.list()).records).toEqual([]);

    // Restoring a longer retention window must not resurrect the expired record.
    authorizer.removeRules((rule) => rule.actor.id === "employee-7");
    authorizer.rules.push(...customerAppointmentRules(actors.dispatch));
    await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect((await client.list()).records).toEqual([]);

    const fresh = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-2",
    );
    expect(fresh.generation).toBe(2);
    expect((await client.inspect(fresh.id)).value).toEqual(slotValue("friday", "morning"));
  });

  it("keeps incompatible category versions unreadable to the old client", async () => {
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    const store = createInMemoryMemoryStore();
    const oldRegistry = createFixtureRegistry();
    const oldAuthorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const oldClient = createMemoryClient({
      store,
      clock,
      categories: oldRegistry,
      authorizer: oldAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    const oldRecord = await oldClient.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-old"),
      "op-old",
    );

    const newRegistry = createFixtureRegistry();
    newRegistry.registerSchema({
      id: "slot-v2",
      type: "object",
      fields: {
        ...slotSchema.fields,
        preferredStaff: { type: "string", maxLength: 64 },
      },
    });
    newRegistry.registerCategory({
      id: "appointment-preferences",
      version: 2,
      subjects: ["customer"],
      mode: "explicit",
      keys: {
        "preferred-slot": { schema: "slot-v2", cardinality: "single" },
      },
      retentionDays: 90,
      recall: { maxEntries: 2, maxTokens: 120 },
    });
    const newAuthorizer = new TestAuthorizer({
      rules: [
        {
          actor: actors.dispatch,
          subject: subjects.customer42,
          categoryId: "appointment-preferences",
          version: 2,
          operations: [
            "remember",
            "correct",
            "forget",
            "recall",
            "inspect",
            "list",
            "inspect-deletion",
          ],
          sourceVisible: true,
        },
      ],
    });
    const newClient = createMemoryClient({
      store,
      clock,
      categories: newRegistry,
      authorizer: newAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    clock.advanceDays(90);
    const newRecord = await newClient.remember(
      preferredSlotTarget,
      { ...slotValue("friday", "morning"), preferredStaff: "employee-9" },
      fixtureSource("evt-new"),
      "op-new",
    );
    expect(newRecord.id).toBe(oldRecord.id);
    expect(newRecord.generation).toBe(2);
    expect((await newClient.inspect(newRecord.id)).categoryVersion).toBe(2);

    await expect(oldClient.inspect(newRecord.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect((await oldClient.recall({ text: "morning" })).items).toEqual([]);
    expect((await oldClient.list()).records).toEqual([]);
  });

  it("validates values and subject types before writing to the adapter", async () => {
    const { client, spy, authorizer, registry } = setup();
    const before = spy.total();
    await expect(
      client.remember(
        preferredSlotTarget,
        { ...slotValue("friday", "morning"), unknown: "field" },
        fixtureSource("evt-1"),
        "op-invalid",
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    expect(spy.total()).toBe(before);

    const teamClient = createMemoryClient({
      store: spy.store,
      clock: new FakeClock(),
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    await expect(
      teamClient.remember(
        { category: teamConventionsCategory.id, key: "handover-window" },
        slotValue("thursday", "morning"),
        fixtureSource("evt-team"),
        "op-team",
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    expect(spy.total()).toBe(before);

    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-valid",
    );
    const correctCallsBefore = spy.count("correct");
    await expect(
      client.correct(
        created.id,
        { generation: 1, revision: 1 },
        { weekday: "friday" },
        fixtureSource("evt-2"),
        "op-bad-correct",
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    expect(spy.count("correct")).toBe(correctCallsBefore);
  });
});
