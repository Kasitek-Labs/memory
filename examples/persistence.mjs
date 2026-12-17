import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryStoreUnavailableError,
  createCategoryRegistry,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "@kasitek/memory";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--adapter") args.adapter = argv[++index];
    else if (arg === "--file") args.file = argv[++index];
    else if (arg === "--url") args.url = argv[++index];
    else if (arg === "--schema") args.schema = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const adapter = args.adapter ?? "memory";
if (!["memory", "sqlite", "postgres"].includes(adapter)) {
  throw new Error("Use --adapter memory, sqlite or postgres");
}

const clock = { now: () => new Date("2026-12-13T09:00:00.000Z") };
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
categories.registerCategory({
  id: "appointment-preferences",
  version: 1,
  subjects: ["customer"],
  mode: "explicit",
  keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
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
const target = { category: "appointment-preferences", key: "preferred-slot" };
const slot = (weekday, period) => ({ weekday, period, timeZone: "Africa/Johannesburg" });

let tempDirectory;
const filePath =
  args.file ??
  (adapter === "sqlite"
    ? (() => {
        tempDirectory = mkdtempSync(join(tmpdir(), "kasitek-memory-example-"));
        return join(tempDirectory, "memory.sqlite");
      })()
    : undefined);
const postgresUrl =
  args.url ?? process.env.MEMORY_EXAMPLE_POSTGRES_URL ?? process.env.MEMORY_TEST_POSTGRES_URL;
const postgresSchema =
  args.schema ??
  (adapter === "postgres" ? `memory_example_${Date.now().toString(36)}` : undefined);

async function openStore() {
  if (adapter === "memory") return createInMemoryMemoryStore();
  if (adapter === "sqlite") {
    const { createSqliteMemoryStore } = await import("@kasitek/memory/sqlite");
    return createSqliteMemoryStore({ databasePath: filePath });
  }
  if (!postgresUrl) {
    throw new MemoryStoreUnavailableError(
      "PostgreSQL example requires --url or MEMORY_TEST_POSTGRES_URL",
      false,
    );
  }
  const { createPostgresMemoryStore } = await import("@kasitek/memory/postgres");
  return createPostgresMemoryStore({
    connectionString: postgresUrl,
    schema: postgresSchema,
  });
}

let store;
try {
  store = await openStore();
  if (typeof store.migrate === "function") await store.migrate();
  let memory = createMemoryClient({ store, clock, categories, authorizer, identity });
  const created = await memory.remember(
    target,
    slot("thursday", "morning"),
    { type: "conversation-event", id: "evt-1" },
    "op-remember-1",
  );
  const before = await memory.recall({
    keys: [{ categoryId: target.category, key: target.key }],
    text: "morning",
  });
  assert.equal(before.items.length, 1);
  assert.equal(before.items[0].value.weekday, "thursday");

  if (adapter !== "memory") {
    await store.close();
    store = await openStore();
    if (typeof store.migrate === "function") await store.migrate();
    memory = createMemoryClient({ store, clock, categories, authorizer, identity });
    const reopened = await memory.inspect(created.id);
    assert.equal(reopened.value.weekday, "thursday");
  }

  const corrected = await memory.correct(
    created.id,
    { generation: created.generation, revision: created.revision },
    slot("friday", "morning"),
    { type: "conversation-event", id: "evt-2" },
    "op-correct-1",
  );
  const after = await memory.recall({ text: "morning" });
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].value.weekday, "friday");
  assert.equal(after.items[0].revision, corrected.revision);

  const deleted = await memory.forget(
    created.id,
    { generation: corrected.generation, revision: corrected.revision },
    "op-forget-1",
  );
  assert.equal(deleted.status, "pending");
  assert.deepEqual((await memory.recall({ text: "morning" })).items, []);
  assert.deepEqual((await memory.list()).records, []);
  if (typeof store.sweep === "function") {
    const report = await store.sweep({ now: clock.now().toISOString() });
    assert.equal(report.completed, 1);
    const status = await memory.deletionStatus(created.id);
    assert.equal(status.status, "complete");
  }

  // Typed unavailable path: a missing required store never silently falls back to memory.
  assert.throws(
    () =>
      createMemoryClient({ store: undefined, clock, categories, authorizer, identity }),
    (error) => error instanceof MemoryStoreUnavailableError,
  );
  console.log(`Memory persistence example (${adapter}): OK`);
} finally {
  if (store && typeof store.close === "function") await store.close();
  if (tempDirectory) rmSync(tempDirectory, { recursive: true, force: true });
}
