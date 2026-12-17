import { describe, expect, it } from "vitest";
import {
  MemoryRetrievalError,
  MemoryValidationError,
  createInMemoryMemoryStore,
  createMemoryClient,
  type MemoryRecord,
} from "../src/index.js";
import { createDeterministicEmbeddingProvider } from "../src/embeddings/index.js";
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
  slotValue,
  subjects,
} from "./support/index.js";
import {
  SemanticTestStore,
  createRecordingProvider,
} from "./support/semantic.js";

const concepts = [
  ["meeting", "meetings", "appointment", "appointments", "discussion"],
  ["afternoon", "after lunch", "post-lunch", "later in the day"],
  ["morning", "before noon", "early"],
];

function setup(options: {
  store?: SemanticTestStore;
  binding?: boolean;
  providerOptions?: Parameters<typeof createDeterministicEmbeddingProvider>[0];
  clientRetrieval?: Record<string, unknown>;
  limits?: { maxEntries?: number; maxTokens?: number; candidateWindow?: number };
} = {}) {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = createFixtureRegistry();
  const store = options.store ?? new SemanticTestStore();
  const base = createDeterministicEmbeddingProvider({
    dimensions: 32,
    concepts,
    ...(options.providerOptions ?? {}),
  });
  const recording = createRecordingProvider(base);
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    ...(options.binding === false
      ? {}
      : {
          retrieval: {
            provider: recording.provider,
            fieldPolicyVersion: "fields-v1",
            minSimilarity: 0.35,
            ...(options.clientRetrieval ?? {}),
          },
        }),
  });
  return { clock, registry, store, base, recording, authorizer, client };
}

describe("MEM-37 semantic recall in the standalone SDK", () => {
  it("retrieves a permitted paraphrase semantically while lexical recall misses", async () => {
    const { client, store, base, recording } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    await client.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    const [documentVector] = await base.encodeDocuments([
      "friday afternoon Africa/Johannesburg",
    ]);
    store.setVector(created.id, documentVector!.values);

    const queryText = "When would a discussion after lunch be convenient?";
    const lexical = await client.recall({ text: queryText });
    expect(lexical.items).toEqual([]);
    expect(recording.queryCalls).toEqual([]);

    const semantic = await client.recall({ text: queryText, mode: "semantic" });
    expect(semantic.items).toHaveLength(1);
    expect(semantic.items[0]).toMatchObject({
      id: created.id,
      key: "preferred-slot",
      reasonCode: "semantic-match",
      value: slotValue("friday", "afternoon"),
    });
    expect(recording.queryCalls).toEqual([queryText]);
    expect(store.semanticQueries).toBe(1);
    expect(semantic.degraded).toBeUndefined();
  });

  it("revalidates semantic candidates against current heads, expiry and authorization", async () => {
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    const registry = createFixtureRegistry();
    const store = new SemanticTestStore();
    const rules = customerAppointmentRules(actors.dispatch).map((rule) =>
      rule.categoryId === "communication-preferences"
        ? { ...rule, retentionDays: 1 }
        : rule,
    );
    const authorizer = new TestAuthorizer({ rules });
    const base = createDeterministicEmbeddingProvider({ dimensions: 16, concepts });
    const recording = createRecordingProvider(base);
    const client = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: recording.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.1,
      },
    });
    const otherClient = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: new TestAuthorizer({
        rules: customerAppointmentRules(actors.unrelated, undefined, subjects.customer43),
      }),
      identity: identityFor(actors.unrelated, subjects.customer43),
    });

    const appointment = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    const oldAppointment = await client.inspect(appointment.id);
    const corrected = await client.correct(
      appointment.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "afternoon"),
      fixtureSource("evt-correct", "2026-12-13T09:01:00Z"),
      "op-correct",
    );
    const language = await client.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    const expiredLanguage = await client.inspect(language.id);
    const otherSubject = await otherClient.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-other"),
      "op-other",
    );
    const otherRecord = await otherClient.inspect(otherSubject.id);
    const current = await client.inspect(appointment.id);
    clock.advanceDays(2);

    store.overrideCandidates = async () => ({
      truncated: false,
      candidates: [
        {
          record: { ...oldAppointment, generation: 1, revision: 1 } as MemoryRecord,
          similarity: 0.99,
        },
        { record: otherRecord as MemoryRecord, similarity: 0.98 },
        { record: expiredLanguage as MemoryRecord, similarity: 0.97 },
        { record: current as MemoryRecord, similarity: 0.6 },
      ],
    });

    const page = await client.recall({
      text: "discussion after lunch",
      mode: "semantic",
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: appointment.id,
      generation: corrected.generation,
      revision: corrected.revision,
      value: slotValue("friday", "afternoon"),
      reasonCode: "semantic-match",
    });
    expect(recording.queryCalls).toHaveLength(1);

    // A stale candidate for a revision that was corrected afterwards cannot revive it.
    store.overrideCandidates = async () => ({
      truncated: false,
      candidates: [{ record: oldAppointment as MemoryRecord, similarity: 0.99 }],
    });
    expect(
      (await client.recall({ text: "morning discussion", mode: "semantic" })).items,
    ).toEqual([]);
  });

  it("fuses lexical and semantic lists with reciprocal rank fusion and explicit priority", async () => {
    const { client, store, base, recording } = setup({
      providerOptions: { dimensions: 2, concepts: [] },
    });
    const appointment = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    const language = await client.remember(
      preferredLanguageTarget,
      { language: "Friday English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    const queryVector = await base.encodeQuery("friday");
    store.setVector(appointment.id, queryVector.values);
    // Orthogonal vector: below the 0.5 similarity threshold, so it is lexical-only.
    store.setVector(language.id, [-queryVector.values[1]!, queryVector.values[0]!]);

    const hybrid = await client.recall({ text: "friday", mode: "hybrid" });
    expect(hybrid.items.map((item) => item.id)).toEqual([appointment.id, language.id]);
    expect(hybrid.items[0]?.reasonCode).toBe("lexical+semantic");
    expect(hybrid.items[1]?.reasonCode).toBe("lexical-match");
    expect(recording.queryCalls).toEqual(["friday"]);

    const withExplicit = await client.recall({
      text: "friday",
      mode: "hybrid",
      keys: [{ categoryId: "communication-preferences", key: "preferred-language" }],
    });
    expect(withExplicit.items.map((item) => item.id)).toEqual([
      language.id,
      appointment.id,
    ]);
    expect(withExplicit.items[0]?.reasonCode).toBe("explicit-key+lexical");

    recording.queryCalls.length = 0;
    const exact = await client.recall({
      mode: "exact",
      text: "friday",
      keys: [{ categoryId: "communication-preferences", key: "preferred-language" }],
    });
    expect(exact.items.map((item) => item.id)).toEqual([language.id]);
    expect(exact.items[0]?.reasonCode).toBe("explicit-key");
    expect(recording.queryCalls).toEqual([]);
  });
});

describe("MEM-35/37 retrieval egress, failures and cancellation", () => {
  it("makes zero provider calls for empty queries, denied categories, unsupported modes and pre-aborted recall", async () => {
    const { client, store, recording, registry, clock, authorizer } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    store.setVector(created.id, [1, 0, 0, 0, 0, 0, 0, 0]);

    const empty = await client.recall({ text: "   ", mode: "semantic" });
    expect(empty.items).toEqual([]);
    const filtered = await client.recall({
      text: "discussion",
      mode: "semantic",
      categories: ["team-conventions"],
    });
    expect(filtered.items).toEqual([]);
    expect(recording.queryCalls).toEqual([]);
    expect(store.semanticQueries).toBe(0);

    const controller = new AbortController();
    controller.abort();
    await expect(
      client.recall({ text: "discussion", mode: "semantic", signal: controller.signal }),
    ).rejects.toMatchObject({ code: "retrieval_error", reason: "aborted" });
    expect(recording.queryCalls).toEqual([]);
    expect(store.semanticQueries).toBe(0);

    const plainStore = createInMemoryMemoryStore();
    const plainAuthorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const plainClient = createMemoryClient({
      store: plainStore,
      clock,
      categories: registry,
      authorizer: plainAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: recording.provider,
        fieldPolicyVersion: "fields-v1",
      },
    });
    await expect(
      plainClient.recall({ text: "discussion", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "unsupported_mode" });

    const noBinding = setup({ binding: false });
    await expect(
      noBinding.client.recall({ text: "discussion", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "unsupported_mode" });

    const noQuerySupport = createRecordingProvider(
      createDeterministicEmbeddingProvider({ dimensions: 4 }),
      { capabilities: { supportsQuery: false } },
    );
    const unsupportedClient = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: noQuerySupport.provider,
        fieldPolicyVersion: "fields-v1",
      },
    });
    await expect(
      unsupportedClient.recall({ text: "discussion", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "unsupported_mode" });
    expect(recording.queryCalls).toEqual([]);
    expect(noQuerySupport.queryCalls).toEqual([]);
    expect(store.semanticQueries).toBe(0);

    await expect(
      client.recall({ text: "discussion", mode: "graph" as never }),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    await expect(
      client.recall({ text: "discussion", mode: "semantic", signal: "nope" as never }),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    expect(recording.queryCalls).toEqual([]);
  });

  it("requires explicit remote query-text permission and reports configured lexical fallback", async () => {
    const { client, store, base, recording, clock, registry, authorizer } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    store.setVector(created.id, await base.encodeQuery("friday morning").then((v) => v.values));
    const remote = createRecordingProvider(base, { capabilities: { remote: true } });
    const remoteClient = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: remote.provider,
        fieldPolicyVersion: "fields-v1",
      },
    });
    await expect(
      remoteClient.recall({ text: "friday morning", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "egress_denied" });
    expect(remote.queryCalls).toEqual([]);
    expect(store.semanticQueries).toBe(0);

    const permitted = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: remote.provider,
        fieldPolicyVersion: "fields-v1",
        allowRemoteQueryText: true,
      },
    });
    const allowed = await permitted.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(allowed.items.map((item) => item.id)).toEqual([created.id]);
    expect(remote.queryCalls).toHaveLength(1);

    const fallbackRemote = createRecordingProvider(base, {
      capabilities: { remote: true },
    });
    const fallbackClient = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: fallbackRemote.provider,
        fieldPolicyVersion: "fields-v1",
        fallback: "lexical",
      },
    });
    const degraded = await fallbackClient.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(degraded.items).toHaveLength(1);
    expect(degraded.items[0]).toMatchObject({
      id: created.id,
      reasonCode: "lexical-match",
    });
    expect(degraded.degraded).toEqual([
      { code: "egress_denied", fallback: "lexical" },
    ]);
    expect(fallbackRemote.queryCalls).toEqual([]);
    expect(recording.queryCalls).toEqual([]);
  });

  it("maps provider failures, timeouts, malformed vectors and cancellation with optional fallback", async () => {
    const { client, store, base, recording, clock, registry, authorizer } = setup();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    store.setVector(created.id, await base.encodeQuery("friday morning").then((v) => v.values));

    const makeClient = (retrieval: Record<string, unknown>, provider = recording.provider) =>
      createMemoryClient({
        store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
        retrieval: {
          provider,
          fieldPolicyVersion: "fields-v1",
          ...retrieval,
        },
      });

    recording.queryImpl = async () => {
      throw new Error("provider secret detail");
    };
    const unavailable = await client
      .recall({ text: "friday morning", mode: "semantic" })
      .catch((error) => error);
    expect(unavailable).toBeInstanceOf(MemoryRetrievalError);
    expect(unavailable).toMatchObject({ reason: "provider_unavailable" });
    expect((unavailable as Error).message).not.toContain("secret detail");

    const fallbackClient = makeClient({ fallback: "lexical" });
    const fallback = await fallbackClient.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(fallback.items.map((item) => item.id)).toEqual([created.id]);
    expect(fallback.degraded).toEqual([
      { code: "provider_unavailable", fallback: "lexical" },
    ]);

    recording.queryImpl = async () => ({ values: [1, Number.NaN], dimensions: 2 });
    await expect(
      client.recall({ text: "friday morning", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "malformed_vector" });
    const malformedFallback = await fallbackClient.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(malformedFallback.degraded).toEqual([
      { code: "malformed_vector", fallback: "lexical" },
    ]);

    recording.queryImpl = () => new Promise(() => undefined);
    const timeoutClient = makeClient({ timeoutMs: 15 });
    await expect(
      timeoutClient.recall({ text: "friday morning", mode: "semantic" }),
    ).rejects.toMatchObject({ reason: "timeout" });
    const timeoutFallbackClient = makeClient({ timeoutMs: 15, fallback: "lexical" });
    const timeoutFallback = await timeoutFallbackClient.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(timeoutFallback.items).toHaveLength(1);
    expect(timeoutFallback.degraded).toEqual([
      { code: "timeout", fallback: "lexical" },
    ]);

    const controller = new AbortController();
    const pending = client.recall({
      text: "friday morning",
      mode: "semantic",
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "aborted" });

    recording.queryImpl = async () => ({
      values: [1, ...new Array<number>(31).fill(0)],
      dimensions: 32,
    });
    const failingStoreStore = new SemanticTestStore();
    const failingStoreClient = createMemoryClient({
      store: {
        ...failingStoreStore,
        async querySemanticCandidates() {
          throw new MemoryRetrievalError("index_unavailable");
        },
        remember: failingStoreStore.remember.bind(failingStoreStore),
        correct: failingStoreStore.correct.bind(failingStoreStore),
        forget: failingStoreStore.forget.bind(failingStoreStore),
        inspect: failingStoreStore.inspect.bind(failingStoreStore),
        list: failingStoreStore.list.bind(failingStoreStore),
        queryCandidates: failingStoreStore.queryCandidates.bind(failingStoreStore),
        deletionStatus: failingStoreStore.deletionStatus.bind(failingStoreStore),
      },
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: recording.provider,
        fieldPolicyVersion: "fields-v1",
        fallback: "lexical",
      },
    });
    const indexDegraded = await failingStoreClient.recall({
      text: "friday morning",
      mode: "semantic",
    });
    expect(indexDegraded.degraded).toEqual([
      { code: "index_unavailable", fallback: "lexical" },
    ]);
  });

  it("rejects binding identity mismatches before any provider call", async () => {
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const store = new SemanticTestStore();
    const authorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const recording = createRecordingProvider(
      createDeterministicEmbeddingProvider({ dimensions: 4 }),
    );
    expect(() =>
      createMemoryClient({
        store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
        retrieval: {
          provider: recording.provider,
          fieldPolicyVersion: "fields-v1",
          index: {
            provider: "deterministic",
            model: "deterministic-v1",
            modelVersion: "1",
            dimensions: 8,
            fieldPolicyVersion: "fields-v1",
          },
        },
      }),
    ).toThrow(MemoryRetrievalError);
    expect(recording.queryCalls).toEqual([]);
    expect(() =>
      createMemoryClient({
        store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
        retrieval: {
          provider: recording.provider,
          fieldPolicyVersion: "fields-v1",
          fallback: "remote" as never,
        },
      }),
    ).toThrow(MemoryValidationError);
  });
});
