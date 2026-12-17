import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  MemoryNotFoundError,
  MemoryRetrievalError,
  createMemoryClient,
  type BoundMemory,
  type EmbeddingProvider,
} from "../src/index.js";
import { createDeterministicEmbeddingProvider } from "../src/embeddings/index.js";
import {
  createPostgresMemoryStore,
  type PostgresMemoryStoreOptions,
} from "../src/postgres/index.js";
import {
  createPgVectorMemoryStore,
  type PgVectorMemoryStoreOptions,
} from "../src/pgvector/index.js";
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
  scopeWith,
  slotValue,
  subjects,
} from "./support/index.js";

const PGVECTOR_URL = process.env.MEMORY_TEST_PGVECTOR_URL;
const PLAIN_POSTGRES_URL = process.env.MEMORY_TEST_POSTGRES_URL;
const describePgVector = PGVECTOR_URL ? describe : describe.skip;
const describePlain = PLAIN_POSTGRES_URL ? describe : describe.skip;
const { Pool } = pg;

const schemas: string[] = [];
const stores: Array<{ close(): Promise<void> }> = [];

function uniqueSchema(prefix = "mem_vec"): string {
  const schema = `${prefix}_${randomBytes(6).toString("hex")}`;
  schemas.push(schema);
  return schema;
}

async function withPool<T>(
  url: string | undefined,
  fn: (pool: InstanceType<typeof Pool>) => Promise<T>,
): Promise<T> {
  if (!url) throw new Error("PostgreSQL test URL is required");
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

function newStore(
  schema: string,
  options: Partial<PgVectorMemoryStoreOptions> = {},
): ReturnType<typeof createPgVectorMemoryStore> {
  if (!PGVECTOR_URL) throw new Error("MEMORY_TEST_PGVECTOR_URL is required");
  const store = createPgVectorMemoryStore({
    connectionString: PGVECTOR_URL,
    schema,
    autoMigrate: true,
    ...options,
  });
  stores.push(store);
  return store;
}

const concepts = [
  ["meeting", "meetings", "appointment", "appointments", "discussion"],
  ["afternoon", "after lunch", "post-lunch", "later in the day"],
  ["morning", "before noon", "early"],
];

const searchableFields = {
  "appointment-preferences": { "preferred-slot": ["weekday", "period", "timeZone"] },
  "communication-preferences": { "preferred-language": ["language"] },
};

function makeProvider(
  base: EmbeddingProvider,
  hooks: {
    queryImpl?: EmbeddingProvider["encodeQuery"];
    documentImpl?: EmbeddingProvider["encodeDocuments"];
  } = {},
): { provider: EmbeddingProvider; queryCalls: string[]; documentCalls: string[][] } {
  const queryCalls: string[] = [];
  const documentCalls: string[][] = [];
  const provider: EmbeddingProvider = {
    id: base.id,
    capabilities: base.capabilities,
    async encodeQuery(text, options) {
      queryCalls.push(text);
      if (hooks.queryImpl) return hooks.queryImpl(text, options);
      return base.encodeQuery(text, options);
    },
    async encodeDocuments(texts, options) {
      documentCalls.push([...texts]);
      if (hooks.documentImpl) return hooks.documentImpl(texts, options);
      return base.encodeDocuments(texts, options);
    },
  };
  return { provider, queryCalls, documentCalls };
}

function setup(
  schema: string,
  options: {
    baseProvider?: EmbeddingProvider;
    clientRetrieval?: Record<string, unknown>;
    storeOptions?: Partial<PgVectorMemoryStoreOptions>;
  } = {},
) {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = createFixtureRegistry();
  const store = newStore(schema, options.storeOptions ?? {});
  const baseProvider =
    options.baseProvider ??
    createDeterministicEmbeddingProvider({ dimensions: 32, concepts });
  const hooks: {
    queryImpl?: EmbeddingProvider["encodeQuery"];
    documentImpl?: EmbeddingProvider["encodeDocuments"];
  } = {};
  const wrapped = makeProvider(baseProvider, hooks);
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
    retrieval: {
      provider: wrapped.provider,
      fieldPolicyVersion: "fields-v1",
      minSimilarity: 0.35,
      ...(options.clientRetrieval ?? {}),
    },
  });
  return {
    clock,
    registry,
    store,
    authorizer,
    baseProvider,
    provider: wrapped.provider,
    hooks,
    queryCalls: wrapped.queryCalls,
    documentCalls: wrapped.documentCalls,
    client,
  };
}

function clientFor(
  setupState: ReturnType<typeof setup>,
  identity: ReturnType<typeof identityFor>,
  rules: ReturnType<typeof customerAppointmentRules>,
  retrieval?: Record<string, unknown>,
): BoundMemory {
  const authorizer = new TestAuthorizer({ rules });
  return createMemoryClient({
    store: setupState.store,
    clock: setupState.clock,
    categories: setupState.registry,
    authorizer,
    identity,
    ...(retrieval !== undefined
      ? { retrieval }
      : {
          retrieval: {
            provider: setupState.provider,
            fieldPolicyVersion: "fields-v1",
            minSimilarity: 0.35,
          },
        }),
  });
}

afterAll(async () => {
  for (const store of stores) {
    await store.close().catch(() => undefined);
  }
  if (PGVECTOR_URL && schemas.length > 0) {
    await withPool(PGVECTOR_URL, async (pool) => {
      for (const schema of schemas) {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    });
  }
});

describePgVector("MEM-36 pgvector index lifecycle and MEM-37 semantic recall", () => {
  it("indexes existing and new records, processes jobs and recalls a paraphrase", async () => {
    const schema = uniqueSchema();
    const state = setup(schema);
    const registration = await state.store.registerVectorIndex({
      provider: state.provider,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });
    expect(registration).toMatchObject({ created: true, queued: 0 });
    expect(await state.store.migrate()).toEqual({ applied: [] });

    const created = await state.client.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    await state.client.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    let builds = await state.store.listVectorIndexBuilds({
      indexId: registration.indexId,
    });
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({
      buildId: registration.buildId,
      state: "active",
      entryCount: 0,
      pendingJobs: 2,
    });

    const report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report).toEqual({ processed: 2, completed: 2, failed: 0, stale: 0 });
    expect(state.documentCalls).toEqual(
      expect.arrayContaining([
        ["friday afternoon Africa/Johannesburg"],
        ["English"],
      ]),
    );
    builds = await state.store.listVectorIndexBuilds({ indexId: registration.indexId });
    expect(builds[0]).toMatchObject({ entryCount: 2, pendingJobs: 0 });

    const queryText = "When would a discussion after lunch be convenient?";
    expect((await state.client.recall({ text: queryText })).items).toEqual([]);
    const semantic = await state.client.recall({ text: queryText, mode: "semantic" });
    expect(semantic.items).toHaveLength(1);
    expect(semantic.items[0]).toMatchObject({
      id: created.id,
      key: "preferred-slot",
      generation: 1,
      revision: 1,
      value: slotValue("friday", "afternoon"),
      reasonCode: "semantic-match",
    });
    expect(semantic.degraded).toBeUndefined();
    expect(state.queryCalls).toEqual([queryText]);
  });

  it("keeps unauthorized tenants, expired records and corrected revisions out of semantic recall", async () => {
    const schema = uniqueSchema();
    const state = setup(schema);
    const rules = customerAppointmentRules(actors.dispatch).map((rule) =>
      rule.categoryId === "communication-preferences"
        ? { ...rule, retentionDays: 1 }
        : rule,
    );
    state.authorizer.rules.length = 0;
    state.authorizer.rules.push(...rules);
    const client = clientFor(
      state,
      identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      rules,
      {
        provider: state.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.35,
      },
    );
    await state.store.registerVectorIndex({
      provider: state.provider,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });

    const otherSubjectClient = clientFor(
      state,
      identityFor(actors.unrelated, subjects.customer43),
      customerAppointmentRules(actors.unrelated, undefined, subjects.customer43),
    );
    const otherTenantClient = clientFor(
      state,
      identityFor(actors.dispatch, subjects.customer42, {
        agentId: "dispatch",
        scope: scopeWith({ tenantId: "south" }),
      }),
      customerAppointmentRules(actors.dispatch),
    );

    const appointment = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    const language = await client.remember(
      preferredLanguageTarget,
      { language: "Friday afternoon English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    const otherSubject = await otherSubjectClient.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-other-subject"),
      "op-other-subject",
    );
    const otherTenant = await otherTenantClient.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-other-tenant"),
      "op-other-tenant",
    );
    const corrected = await client.correct(
      appointment.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "afternoon"),
      fixtureSource("evt-correct", "2026-12-13T09:05:00Z"),
      "op-correct",
    );
    expect(corrected.revision).toBe(2);
    // Before processing, live heads already hide the old revision and queued jobs remain.
    expect((await client.recall({ text: "discussion after lunch", mode: "semantic" })).items).toEqual(
      [],
    );
    const report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report.failed).toBe(0);
    expect(report.stale).toBe(1);
    expect(state.documentCalls.some((call) => call[0]?.includes("thursday morning"))).toBe(false);

    state.clock.advanceDays(2);
    const nowIso = state.clock.iso();
    const page = await client.recall({
      text: "When would a discussion after lunch be convenient?",
      mode: "semantic",
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: appointment.id,
      generation: 1,
      revision: 2,
      value: slotValue("friday", "afternoon"),
      reasonCode: "semantic-match",
    });
    const returnedIds = page.items.map((item) => item.id);
    expect(returnedIds).not.toContain(otherSubject.id);
    expect(returnedIds).not.toContain(otherTenant.id);
    expect(returnedIds).not.toContain(language.id);
    const expiredQuery = await client.recall({
      text: "English language",
      mode: "semantic",
    });
    expect(expiredQuery.items.map((item) => item.id)).not.toContain(language.id);

    // Expiry fencing hides the expired record and queues physical vector cleanup.
    const sweep = await state.store.sweep({ now: nowIso });
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    await state.store.processVectorIndexJobs({ provider: state.provider, now: nowIso });
    await withPool(PGVECTOR_URL, async (pool) => {
      const rows = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count
         FROM "${schema}".vector_entries ve
         JOIN "${schema}".partitions p ON p.partition_id = ve.partition_id
         WHERE p.store_id = 'default' AND ve.record_id = $1`,
        [language.id],
      );
      expect(Number(rows.rows[0]?.count)).toBe(0);
      const oldRows = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".vector_entries
         WHERE record_id = $1 AND NOT (generation = 1 AND revision = 2)`,
        [appointment.id],
      );
      expect(Number(oldRows.rows[0]?.count)).toBe(0);
    });
  });

  it("prevents stale jobs from republishing forgotten, expired or corrected revisions", async () => {
    const schema = uniqueSchema();
    const state = setup(schema);
    const rules = customerAppointmentRules(actors.dispatch).map((rule) =>
      rule.categoryId === "communication-preferences"
        ? { ...rule, retentionDays: 1 }
        : rule,
    );
    state.authorizer.rules.length = 0;
    state.authorizer.rules.push(...rules);
    const client = clientFor(
      state,
      identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      rules,
      {
        provider: state.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.35,
      },
    );
    await state.store.registerVectorIndex({
      provider: state.provider,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });

    const appointment = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-old"),
      "op-old",
    );
    const corrected = await client.correct(
      appointment.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "afternoon"),
      fixtureSource("evt-new", "2026-12-13T09:05:00Z"),
      "op-new",
    );
    expect(corrected.revision).toBe(2);
    let builds = await state.store.listVectorIndexBuilds();
    expect(builds[0]?.pendingJobs).toBe(3);
    let report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report).toEqual({ processed: 3, completed: 2, failed: 0, stale: 1 });
    expect(state.documentCalls.some((call) => call[0]?.includes("thursday"))).toBe(false);
    expect(
      state.documentCalls.some((call) => call[0]?.includes("friday afternoon")),
    ).toBe(true);

    // A record forgotten while its upsert job is still pending must never appear.
    const language = await client.remember(
      preferredLanguageTarget,
      { language: "PENDING_FORGET_CANARY" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    await client.forget(language.id, { generation: 1, revision: 1 }, "op-forget");
    builds = await state.store.listVectorIndexBuilds();
    expect(builds[0]?.entryCount).toBe(1);
    report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report.stale).toBeGreaterThanOrEqual(1);
    expect(state.documentCalls.some((call) => call[0]?.includes("CANARY"))).toBe(false);
    expect((await client.recall({ text: "discussion after lunch", mode: "semantic" })).items)
      .toHaveLength(1);

    // An expired record with a pending job is skipped without encoding.
    const expiring = await client.remember(
      preferredLanguageTarget,
      { language: "EXPIRING_AFTER_LUNCH" },
      fixtureSource("evt-expire"),
      "op-expire",
    );
    expect(expiring.id).toBe(language.id);
    state.clock.advanceDays(2);
    report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report.stale).toBeGreaterThanOrEqual(1);
    expect(state.documentCalls.some((call) => call[0]?.includes("EXPIRING"))).toBe(false);
    const sweep = await state.store.sweep({ now: state.clock.iso() });
    expect(sweep.completed).toBeGreaterThanOrEqual(1);
    await state.store.processVectorIndexJobs({ provider: state.provider, now: state.clock.iso() });
    await withPool(PGVECTOR_URL, async (pool) => {
      const rows = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".vector_entries WHERE record_id = $1`,
        [language.id],
      );
      expect(Number(rows.rows[0]?.count)).toBe(0);
      const live = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".vector_entries WHERE record_id = $1`,
        [appointment.id],
      );
      expect(Number(live.rows[0]?.count)).toBe(1);
    });
  });

  it("isolates model version and dimension indexes and switches rebuilds only after parity", async () => {
    const schema = uniqueSchema();
    const providerOne = createDeterministicEmbeddingProvider({
      dimensions: 8,
      model: "deterministic-v1",
      modelVersion: "1",
      concepts,
    });
    const providerTwo = createDeterministicEmbeddingProvider({
      dimensions: 4,
      model: "deterministic-v1",
      modelVersion: "2",
      concepts,
    });
    const state = setup(schema, { baseProvider: providerOne });
    const clientOne = state.client;
    const queryHooks: {
      queryImpl?: EmbeddingProvider["encodeQuery"];
      documentImpl?: EmbeddingProvider["encodeDocuments"];
    } = {};
    const wrappedTwo = makeProvider(providerTwo, queryHooks);
    const clientTwo = createMemoryClient({
      store: state.store,
      clock: state.clock,
      categories: state.registry,
      authorizer: state.authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: wrappedTwo.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.35,
      },
    });
    const indexOne = await state.store.registerVectorIndex({
      provider: providerOne,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });
    const indexTwo = await state.store.registerVectorIndex({
      provider: providerTwo,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });
    expect(indexOne.indexId).not.toBe(indexTwo.indexId);

    await clientOne.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    expect(
      await state.store.processVectorIndexJobs({
        provider: providerOne,
        now: state.clock.iso(),
      }),
    ).toEqual({ processed: 1, completed: 1, failed: 0, stale: 0 });
    // Jobs for the other model version and dimension remain queued separately.
    expect(
      await state.store.processVectorIndexJobs({
        provider: providerOne,
        now: state.clock.iso(),
      }),
    ).toEqual({ processed: 0, completed: 0, failed: 0, stale: 0 });
    expect(
      await state.store.processVectorIndexJobs({
        provider: providerTwo,
        now: state.clock.iso(),
      }),
    ).toEqual({ processed: 1, completed: 1, failed: 0, stale: 0 });

    const queryText = "When would a discussion after lunch be convenient?";
    expect((await clientOne.recall({ text: queryText, mode: "semantic" })).items).toHaveLength(1);
    expect((await clientTwo.recall({ text: queryText, mode: "semantic" })).items).toHaveLength(1);

    // Unknown field policy identity reports index_unavailable and falls back only if configured.
    const wrongIdentityClient = clientFor(
      state,
      identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      customerAppointmentRules(actors.dispatch),
      {
        provider: wrappedTwo.provider,
        fieldPolicyVersion: "fields-v2",
        fallback: "lexical",
      },
    );
    const wrong = await wrongIdentityClient.recall({
      text: "friday afternoon",
      mode: "semantic",
    });
    expect(wrong.items).toHaveLength(1);
    expect(wrong.degraded).toEqual([{ code: "index_unavailable", fallback: "lexical" }]);

    await clientOne.remember(
      preferredLanguageTarget,
      { language: "Friday afternoon English" },
      fixtureSource("evt-lang"),
      "op-lang",
    );
    await state.store.processVectorIndexJobs({ provider: providerOne, now: state.clock.iso() });
    await state.store.processVectorIndexJobs({ provider: providerTwo, now: state.clock.iso() });
    let builds = await state.store.listVectorIndexBuilds();
    expect(builds.filter((build) => build.state === "active")).toHaveLength(2);

    const rebuilt = await state.store.rebuildVectorIndex({
      provider: providerOne,
      fieldPolicyVersion: "fields-v1",
      now: state.clock.iso(),
    });
    expect(rebuilt.queued).toBe(2);
    builds = await state.store.listVectorIndexBuilds();
    expect(builds.find((build) => build.buildId === rebuilt.buildId)).toMatchObject({
      state: "building",
      pendingJobs: 2,
      entryCount: 0,
    });
    // Active build still serves reads while the replacement builds.
    expect((await clientOne.recall({ text: queryText, mode: "semantic" })).items).toHaveLength(2);
    const early = await state.store.activateVectorIndex({
      buildId: rebuilt.buildId,
      now: state.clock.iso(),
    });
    expect(early).toMatchObject({
      activated: false,
      expectedEntries: 2,
      missingEntries: 2,
      pendingJobs: 2,
    });
    expect(early.problems.length).toBeGreaterThan(0);

    await state.store.processVectorIndexJobs({
      provider: providerOne,
      now: state.clock.iso(),
      limit: 1,
    });
    const partial = await state.store.activateVectorIndex({
      buildId: rebuilt.buildId,
      now: state.clock.iso(),
    });
    expect(partial).toMatchObject({ activated: false, missingEntries: 1, pendingJobs: 1 });

    // Starting another rebuild discards the interrupted building build.
    const replacement = await state.store.rebuildVectorIndex({
      provider: providerOne,
      fieldPolicyVersion: "fields-v1",
      now: state.clock.iso(),
    });
    builds = await state.store.listVectorIndexBuilds({ indexId: indexOne.indexId });
    expect(builds.some((build) => build.buildId === rebuilt.buildId)).toBe(false);
    await expect(
      state.store.activateVectorIndex({
        buildId: rebuilt.buildId,
        now: state.clock.iso(),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    const processed = await state.store.processVectorIndexJobs({
      provider: providerOne,
      now: state.clock.iso(),
    });
    expect(processed.completed).toBe(2);
    const activated = await state.store.activateVectorIndex({
      buildId: replacement.buildId,
      now: state.clock.iso(),
    });
    expect(activated).toMatchObject({
      activated: true,
      expectedEntries: 2,
      installedEntries: 2,
      missingEntries: 0,
      staleEntries: 0,
      pendingJobs: 0,
    });
    builds = await state.store.listVectorIndexBuilds();
    const oldActive = builds.find((build) => build.buildId === indexOne.buildId);
    expect(oldActive).toMatchObject({ state: "retired", entryCount: 0, pendingJobs: 0 });
    expect(builds.find((build) => build.buildId === replacement.buildId)).toMatchObject({
      state: "active",
      entryCount: 2,
    });
    expect(builds.find((build) => build.buildId === indexTwo.buildId)).toMatchObject({
      state: "active",
      entryCount: 2,
    });
    expect((await clientOne.recall({ text: queryText, mode: "semantic" })).items).toHaveLength(2);
    expect((await clientTwo.recall({ text: queryText, mode: "semantic" })).items).toHaveLength(2);

    await withPool(PGVECTOR_URL, async (pool) => {
      const rows = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".vector_entries`,
      );
      expect(Number(rows.rows[0]?.count)).toBe(4);
    });
  });

  it("maps provider failures and retries jobs with leases without leaking query text", async () => {
    const schema = uniqueSchema();
    const state = setup(schema, { storeOptions: { indexRetryDelayMs: 1000 } });
    await state.store.registerVectorIndex({
      provider: state.provider,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });
    const created = await state.client.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-slot"),
      "op-slot",
    );
    state.hooks.documentImpl = async () => {
      throw new MemoryRetrievalError("provider_unavailable", "secret document detail");
    };
    let report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: state.clock.iso(),
    });
    expect(report).toEqual({ processed: 1, completed: 0, failed: 1, stale: 0 });
    // Not due yet.
    expect(
      await state.store.processVectorIndexJobs({
        provider: state.provider,
        now: state.clock.iso(),
      }),
    ).toEqual({ processed: 0, completed: 0, failed: 0, stale: 0 });
    expect((await state.client.recall({ text: "friday afternoon", mode: "semantic" })).items)
      .toEqual([]);
    state.hooks.documentImpl = undefined;
    const retryIso = new Date(Date.parse(state.clock.iso()) + 2000).toISOString();
    report = await state.store.processVectorIndexJobs({
      provider: state.provider,
      now: retryIso,
    });
    expect(report).toEqual({ processed: 1, completed: 1, failed: 0, stale: 0 });
    const page = await state.client.recall({
      text: "When would a discussion after lunch be convenient?",
      mode: "semantic",
    });
    expect(page.items.map((item) => item.id)).toEqual([created.id]);

    // Required semantic fails explicitly when the provider is unavailable; optional fallback reports it.
    state.hooks.queryImpl = async () => {
      throw new MemoryRetrievalError("provider_unavailable", "secret query detail");
    };
    const required = await state.client
      .recall({ text: "friday afternoon", mode: "semantic" })
      .catch((error) => error);
    expect(required).toBeInstanceOf(MemoryRetrievalError);
    expect(required).toMatchObject({ reason: "provider_unavailable" });
    expect((required as Error).message).not.toContain("secret query detail");
    const fallbackClient = createMemoryClient({
      store: state.store,
      clock: state.clock,
      categories: state.registry,
      authorizer: state.authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: state.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.35,
        fallback: "lexical",
      },
    });
    const degraded = await fallbackClient.recall({
      text: "friday afternoon",
      mode: "semantic",
    });
    expect(degraded.items.map((item) => item.id)).toEqual([created.id]);
    expect(degraded.degraded).toEqual([
      { code: "provider_unavailable", fallback: "lexical" },
    ]);
  });

  it("applies erasure markers to restored vectors and blocks until verified", async () => {
    const sourceSchema = uniqueSchema("mem_vec_src");
    const backupSchema = uniqueSchema("mem_vec_bak");
    const restoreSchema = uniqueSchema("mem_vec_rst");
    const state = setup(sourceSchema);
    await state.store.registerVectorIndex({
      provider: state.provider,
      fieldPolicyVersion: "fields-v1",
      searchableFields,
      now: state.clock.iso(),
    });
    const canary = "CANARY_VECTOR_RESTORE_5d1f";
    const created = await state.client.remember(
      preferredSlotTarget,
      slotValue("friday", "afternoon"),
      fixtureSource("evt-canary"),
      "op-canary",
    );
    await state.store.processVectorIndexJobs({ provider: state.provider, now: state.clock.iso() });

    const tables = [
      "meta",
      "partitions",
      "heads",
      "revisions",
      "receipts",
      "cleanup",
      "erasures",
      "vector_indexes",
      "vector_entries",
      "vector_index_jobs",
    ];
    await withPool(PGVECTOR_URL, async (pool) => {
      await pool.query(`CREATE SCHEMA "${backupSchema}"`);
      for (const table of tables) {
        await pool.query(
          `CREATE TABLE "${backupSchema}"."${table}" AS TABLE "${sourceSchema}"."${table}"`,
        );
      }
    });

    await state.client.forget(created.id, { generation: 1, revision: 1 }, "op-forget");
    await state.store.processVectorIndexJobs({ provider: state.provider, now: state.clock.iso() });
    expect((await state.store.sweep({ now: state.clock.iso() })).completed).toBe(1);
    const journal = await state.store.exportErasures();
    expect(journal.markers).toHaveLength(1);

    const restored = newStore(restoreSchema);
    await restored.migrate();
    await withPool(PGVECTOR_URL, async (pool) => {
      for (const table of tables) {
        await pool.query(
          `INSERT INTO "${restoreSchema}"."${table}" SELECT * FROM "${backupSchema}"."${table}"`,
        );
      }
      await pool.query(`
        SELECT setval(
          pg_get_serial_sequence('${restoreSchema}.partitions', 'partition_id'),
          GREATEST(COALESCE((SELECT MAX(partition_id) FROM "${restoreSchema}".partitions), 0), 1),
          COALESCE((SELECT MAX(partition_id) FROM "${restoreSchema}".partitions), 0) > 0
        )
      `);
      await pool.query(`
        SELECT setval(
          pg_get_serial_sequence('${restoreSchema}.erasures', 'event_id'),
          GREATEST(COALESCE((SELECT MAX(event_id) FROM "${restoreSchema}".erasures), 0), 1),
          COALESCE((SELECT MAX(event_id) FROM "${restoreSchema}".erasures), 0) > 0
        )
      `);
    });
    const restoredClient = createMemoryClient({
      store: restored,
      clock: state.clock,
      categories: state.registry,
      authorizer: state.authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      retrieval: {
        provider: state.provider,
        fieldPolicyVersion: "fields-v1",
        minSimilarity: 0.35,
      },
    });
    expect((await restoredClient.inspect(created.id)).value).toEqual(
      slotValue("friday", "afternoon"),
    );
    const before = await restored.verifyRestore(journal);
    expect(before.verified).toBe(false);
    expect(before.remainingVectors).toBeGreaterThanOrEqual(1);
    expect(before.problems.join(" ")).toMatch(/erased value copies remain/);
    expect(before.problems.join(" ")).toMatch(/erased vector entries remain/);

    expect(await restored.applyErasureJournal(journal)).toEqual({
      applied: 1,
      checkpoint: journal.checkpoint,
    });
    expect((await restored.applyErasureJournal(journal)).applied).toBe(0);
    const after = await restored.verifyRestore(journal);
    expect(after).toMatchObject({
      verified: true,
      checkpoint: journal.checkpoint,
      markerCount: 1,
      appliedMarkers: 1,
      remainingValues: 0,
      remainingVectors: 0,
    });
    await expect(restoredClient.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect(
      (await restoredClient.recall({ text: "discussion after lunch", mode: "semantic" })).items,
    ).toEqual([]);
    await withPool(PGVECTOR_URL, async (pool) => {
      const vectors = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${restoreSchema}".vector_entries`,
      );
      const values = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${restoreSchema}".revisions WHERE value_json LIKE $1`,
        [`%${slotValue("friday", "afternoon").period}%`],
      );
      expect(Number(vectors.rows[0]?.count)).toBe(0);
      // The synthetic canary was represented by the same fixture value; no revision rows remain.
      expect(Number(values.rows[0]?.count)).toBe(0);
    });
    void canary;
  });
});

describePlain("pgvector extension availability on plain PostgreSQL", () => {
  it("fails with a typed error when the vector extension is unavailable and plain PostgreSQL still starts", async () => {
    const schema = `mem_novec_${randomBytes(6).toString("hex")}`;
    const store = createPgVectorMemoryStore({
      connectionString: PLAIN_POSTGRES_URL,
      schema,
      autoMigrate: true,
    });
    stores.push(store);
    await expect(store.migrate()).rejects.toMatchObject({
      code: "retrieval_error",
      reason: "vector_extension_unavailable",
    });
    const clock = new FakeClock();
    const base = { scope: { tenantId: "north", projectId: "ops", environment: "test", namespace: "field" }, actor: actors.dispatch, subject: subjects.customer42 };
    await expect(
      store.list({
        authorized: { ...base, operation: "list", categories: [] },
        now: clock.iso(),
        candidateLimit: 10,
      }),
    ).rejects.toMatchObject({ reason: "vector_extension_unavailable" });
    await store.close();

    const plainStore = createPostgresMemoryStore({
      connectionString: PLAIN_POSTGRES_URL,
      schema: `${schema}_plain`,
      autoMigrate: true,
    });
    stores.push(plainStore);
    expect(
      await plainStore.list({
        authorized: { ...base, operation: "list", categories: [] },
        now: clock.iso(),
        candidateLimit: 10,
      }),
    ).toEqual({ records: [], truncated: false });
    await plainStore.close();
    await withPool(PLAIN_POSTGRES_URL, async (pool) => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}_plain" CASCADE`);
    });
  });
});

// Keep option types referenced for editor navigation without emitting runtime code.
export type TestPgVectorOptions = Partial<PgVectorMemoryStoreOptions> & Partial<PostgresMemoryStoreOptions>;
