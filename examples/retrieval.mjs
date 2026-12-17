import assert from "node:assert/strict";
import {
  MemoryRetrievalError,
  MemoryStoreUnavailableError,
  createCategoryRegistry,
  createMemoryClient,
} from "@kasitek/memory";
import { createDeterministicEmbeddingProvider } from "@kasitek/memory/embeddings";
import { createPgVectorMemoryStore } from "@kasitek/memory/pgvector";
import pg from "pg";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--url") args.url = argv[++index];
    else if (arg === "--schema") args.schema = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const url = args.url ?? process.env.MEMORY_EXAMPLE_PGVECTOR_URL ?? process.env.MEMORY_TEST_PGVECTOR_URL;
if (!url) {
  throw new MemoryStoreUnavailableError(
    "pgvector retrieval example requires --url or MEMORY_TEST_PGVECTOR_URL",
    false,
  );
}
const schema = args.schema ?? `memory_retrieval_example_${Date.now().toString(36)}`;

const clock = { now: () => new Date("2026-12-13T09:00:00.000Z") };
const now = clock.now().toISOString();
const categories = createCategoryRegistry();
categories.registerSchema({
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
categories.registerSchema({
  id: "language-v1",
  type: "object",
  fields: { language: { type: "string", minLength: 1, maxLength: 64 } },
});
categories.registerCategory({
  id: "appointment-preferences",
  version: 1,
  subjects: ["customer"],
  mode: "explicit",
  keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
  retentionDays: 90,
  recall: { maxEntries: 2, maxTokens: 120 },
});
categories.registerCategory({
  id: "communication-preferences",
  version: 1,
  subjects: ["customer"],
  mode: "explicit",
  keys: { "preferred-language": { schema: "language-v1", cardinality: "single" } },
  retentionDays: 90,
  recall: { maxEntries: 2, maxTokens: 120 },
});
const authorizer = {
  authorize(request) {
    return {
      operation: request.operation,
      scope: request.identity.scope,
      actor: request.identity.actor,
      subject: request.identity.subject,
      ...(request.identity.agentId ? { agentId: request.identity.agentId } : {}),
      categories: [
        { categoryId: "appointment-preferences", version: 1, sourceVisible: true },
        { categoryId: "communication-preferences", version: 1, sourceVisible: true },
      ],
    };
  },
};
const identity = {
  scope: {
    tenantId: "north",
    projectId: "operations",
    environment: "test",
    namespace: "field",
  },
  actor: { kind: "user", id: "employee-7" },
  subject: { type: "customer", id: "c42" },
  agentId: "dispatch",
};
const provider = createDeterministicEmbeddingProvider({
  dimensions: 32,
  concepts: [
    ["meeting", "meetings", "appointment", "appointments", "discussion"],
    ["afternoon", "after lunch", "post-lunch", "later in the day"],
    ["morning", "before noon", "early"],
    ["language", "speak", "spoken", "english", "tongue"],
  ],
});
const searchableFields = {
  "appointment-preferences": {
    "preferred-slot": ["weekday", "period", "timeZone"],
  },
  "communication-preferences": {
    "preferred-language": ["language"],
  },
};
const binding = {
  provider,
  fieldPolicyVersion: "fields-v1",
  minSimilarity: 0.35,
};

let store;
try {
  store = createPgVectorMemoryStore({
    connectionString: url,
    schema,
    autoMigrate: true,
  });
  await store.migrate();
  await store.registerVectorIndex({
    provider,
    fieldPolicyVersion: "fields-v1",
    searchableFields,
    now,
  });
  const memory = createMemoryClient({
    store,
    clock,
    categories,
    authorizer,
    identity,
    retrieval: binding,
  });
  const slot = await memory.remember(
    { category: "appointment-preferences", key: "preferred-slot" },
    { weekday: "friday", period: "afternoon", timeZone: "Africa/Johannesburg" },
    { type: "conversation-event", id: "evt-slot" },
    "op-slot",
  );
  await memory.remember(
    { category: "communication-preferences", key: "preferred-language" },
    { language: "English" },
    { type: "conversation-event", id: "evt-lang" },
    "op-lang",
  );
  const queued = await store.listVectorIndexBuilds();
  assert.equal(queued[0].pendingJobs, 2);
  const processed = await store.processVectorIndexJobs({ provider, now });
  assert.deepEqual(processed, { processed: 2, completed: 2, failed: 0, stale: 0 });

  const paraphrase = "When would a discussion after lunch be convenient?";
  assert.deepEqual((await memory.recall({ text: paraphrase })).items, []);
  const semantic = await memory.recall({ text: paraphrase, mode: "semantic" });
  assert.equal(semantic.items.length, 1);
  assert.equal(semantic.items[0].id, slot.id);
  assert.equal(semantic.items[0].reasonCode, "semantic-match");
  assert.equal(semantic.items[0].value.period, "afternoon");

  const hybrid = await memory.recall({ text: "friday afternoon", mode: "hybrid" });
  assert.equal(hybrid.items.length, 1);
  assert.equal(hybrid.items[0].id, slot.id);

  // Optional fallback is only used when explicitly configured and is reported.
  const failingProvider = {
    id: "failing-provider",
    capabilities: provider.capabilities,
    async encodeQuery() {
      throw new MemoryRetrievalError("provider_unavailable");
    },
    encodeDocuments: provider.encodeDocuments,
  };
  const fallbackMemory = createMemoryClient({
    store,
    clock,
    categories,
    authorizer,
    identity,
    retrieval: { ...binding, provider: failingProvider, fallback: "lexical" },
  });
  const degraded = await fallbackMemory.recall({
    text: "friday afternoon",
    mode: "semantic",
  });
  assert.equal(degraded.items.length, 1);
  assert.equal(degraded.items[0].reasonCode, "lexical-match");
  assert.deepEqual(degraded.degraded, [
    { code: "provider_unavailable", fallback: "lexical" },
  ]);

  await memory.forget(slot.id, { generation: 1, revision: 1 }, "op-forget");
  assert.deepEqual(
    (await memory.recall({ text: paraphrase, mode: "semantic" })).items,
    [],
  );
  const cleanup = await store.processVectorIndexJobs({ provider, now });
  assert.equal(cleanup.completed, 1);
  const [builds] = await store.listVectorIndexBuilds();
  assert.equal(builds.entryCount, 1);
  console.log("Memory pgvector retrieval example: OK");
} finally {
  if (store) await store.close().catch(() => undefined);
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema.replace(/[^a-z0-9_]/gi, "_")}" CASCADE`);
  } finally {
    await pool.end();
  }
}
