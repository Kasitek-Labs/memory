import assert from "node:assert/strict";
import {
  createCategoryRegistry,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "@kasitek/memory";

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

const memory = createMemoryClient({
  store: createInMemoryMemoryStore(),
  clock,
  categories,
  authorizer,
  identity: {
    scope: {
      tenantId: "north",
      projectId: "operations",
      environment: "test",
      namespace: "field",
    },
    actor: { kind: "user", id: "employee-7" },
    subject: { type: "customer", id: "c42" },
    agentId: "dispatch",
  },
});

const target = { category: "appointment-preferences", key: "preferred-slot" };
const slot = (weekday, period) => ({ weekday, period, timeZone: "Africa/Johannesburg" });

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
console.log("Memory scheduling preference example: OK");
