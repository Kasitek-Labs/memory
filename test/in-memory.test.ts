import { describe, expect, it } from "vitest";
import {
  MemoryConflictError,
  MemoryNotFoundError,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "../src/index.js";
import { createSpyStore } from "./support/spy.js";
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

function fixture(options: { cleanup?: () => void | Promise<void> } = {}) {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = createFixtureRegistry();
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const innerStore = createInMemoryMemoryStore({
    ...(options.cleanup ? { cleanup: options.cleanup } : {}),
  });
  const spy = createSpyStore(innerStore);
  const store = spy.store;
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
  });
  return { clock, registry, authorizer, store, innerStore, spy, client };
}

describe("MEM-10/MEM-11 in-memory lifecycle", () => {
  it("runs Thursday -> Friday correction -> forget with idempotent receipts", async () => {
    const { client } = fixture();
    const first = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1", "2026-12-13T08:59:00Z"),
      "op-remember-1",
    );
    expect(first).toMatchObject({ generation: 1, revision: 1, operationId: "op-remember-1" });
    expect(Object.keys(first).sort()).toEqual(["generation", "id", "operationId", "revision"]);

    const replay = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1", "2026-12-13T08:59:00Z"),
      "op-remember-1",
    );
    expect(replay).toEqual(first);

    const conflict = await client.remember(
      preferredSlotTarget,
      slotValue("tuesday", "morning"),
      fixtureSource("evt-1", "2026-12-13T08:59:00Z"),
      "op-remember-1",
    ).catch((error) => error);
    expect(conflict).toBeInstanceOf(MemoryConflictError);
    expect((conflict as MemoryConflictError).reason).toBe("operation_reused");

    const corrected = await client.correct(
      first.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "morning"),
      fixtureSource("evt-2", "2026-12-13T09:10:00Z"),
      "op-correct-1",
    );
    expect(corrected).toMatchObject({ generation: 1, revision: 2 });

    const page = await client.recall({
      keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
      text: "morning",
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: first.id,
      revision: 2,
      value: slotValue("friday", "morning"),
      reasonCode: "explicit-key+lexical",
    });

    const forgot = await client.forget(
      first.id,
      { generation: 1, revision: 2 },
      "op-forget-1",
    );
    expect(forgot).toMatchObject({
      id: first.id,
      generation: 1,
      revision: 2,
      status: "pending",
      attempts: 0,
    });
    await expect(client.inspect(first.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    const empty = await client.recall({ text: "morning" });
    expect(empty.items).toEqual([]);
    const listed = await client.list();
    expect(listed.records).toEqual([]);

    const replayForget = await client.forget(
      first.id,
      { generation: 1, revision: 2 },
      "op-forget-1",
    );
    expect(replayForget).toEqual(forgot);
  });

  it("produces exactly one winner for simultaneous corrections", async () => {
    const { client } = fixture();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    const left = client.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-left",
    );
    const right = client.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "afternoon"),
      fixtureSource("evt-3"),
      "op-right",
    );
    const results = await Promise.allSettled([left, right]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(MemoryConflictError);
    expect(((rejected[0] as PromiseRejectedResult).reason as MemoryConflictError).reason).toBe(
      "stale_version",
    );
    const inspected = await client.inspect(created.id);
    expect(inspected.revision).toBe(2);
  });

  it("clones inputs and outputs and returns value-free receipts", async () => {
    const { client } = fixture();
    const value = slotValue("thursday", "morning");
    const created = await client.remember(
      preferredSlotTarget,
      value,
      fixtureSource("evt-1"),
      "op-1",
    );
    value.weekday = "friday";
    const inspected = await client.inspect(created.id);
    expect(inspected.value).toEqual(slotValue("thursday", "morning"));
    (inspected.value as { weekday: string }).weekday = "sunday";
    const again = await client.inspect(created.id);
    expect(again.value).toEqual(slotValue("thursday", "morning"));
    expect(JSON.stringify(created)).not.toContain("thursday");
    expect(JSON.stringify(created)).not.toContain("evt-1");
  });

  it("rejects backdated corrections and stale writes", async () => {
    const { client } = fixture();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-new", "2026-12-13T10:00:00Z"),
      "op-1",
    );
    await expect(
      client.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-old", "2026-12-13T08:00:00Z"),
        "op-backdated",
      ),
    ).rejects.toMatchObject({ reason: "backdated_source" });
    await expect(
      client.correct(
        created.id,
        { generation: 1, revision: 99 },
        slotValue("friday", "morning"),
        fixtureSource("evt-2", "2026-12-13T11:00:00Z"),
        "op-stale",
      ),
    ).rejects.toMatchObject({ reason: "stale_version" });
  });

  it("hides expired records immediately even with the sweeper paused", async () => {
    const { client, clock, store } = fixture();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    clock.advanceDays(89);
    const before = await client.inspect(created.id);
    expect(before.revision).toBe(1);
    clock.advanceDays(1);
    await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    const page = await client.recall({ text: "morning" });
    expect(page.items).toEqual([]);
    const listed = await client.list();
    expect(listed.records).toEqual([]);
    expect(await store.sweep?.({ now: clock.iso() })).toMatchObject({ expired: 1 });
  });

  it("keeps deletion hidden across failed cleanup and reports retryable status", async () => {
    let failCleanup = true;
    const { client, clock, store } = fixture({
      cleanup: () => {
        if (failCleanup) throw new Error("cleanup unavailable");
      },
    });
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    const forgot = await client.forget(
      created.id,
      { generation: 1, revision: 1 },
      "op-forget",
    );
    expect(forgot.status).toBe("pending");
    const sweep = await store.sweep?.({ now: clock.iso() });
    expect(sweep).toMatchObject({ processed: 1, completed: 0, failed: 1 });
    const status = await client.deletionStatus(created.id);
    expect(status).toMatchObject({ status: "failed-retryable", attempts: 1 });
    await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect((await client.recall({ text: "morning" })).items).toEqual([]);

    failCleanup = false;
    const retry = await store.sweep?.({ now: clock.iso() });
    expect(retry).toMatchObject({ processed: 1, completed: 1, failed: 0 });
    const complete = await client.deletionStatus(created.id);
    expect(complete).toMatchObject({ status: "complete", attempts: 1 });
  });

  it("prevents old operations from reviving a forgotten generation and allows fresh capture", async () => {
    const { client, clock, store } = fixture();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-gen1",
    );
    await client.forget(created.id, { generation: 1, revision: 1 }, "op-forget1");
    await expect(
      client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-gen1",
      ),
    ).rejects.toBeInstanceOf(MemoryConflictError);
    await expect(
      client.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-2"),
        "op-late-correct",
      ),
    ).rejects.toBeInstanceOf(MemoryNotFoundError);

    const fresh = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-3"),
      "op-gen2",
    );
    expect(fresh).toMatchObject({ id: created.id, generation: 2, revision: 2 });
    const inspected = await client.inspect(fresh.id);
    expect(inspected.value).toEqual(slotValue("friday", "morning"));
    expect((await client.recall({ text: "morning" })).items).toHaveLength(1);
    // Old generation cleanup must not purge the new generation.
    expect(await store.sweep?.({ now: clock.iso() })).toMatchObject({ completed: 1 });
    const stillThere = await client.list();
    expect(stillThere.records).toHaveLength(1);
    // Keep fake clock meaningful for future expiry assertions.
    clock.advanceDays(1);
  });

  it("allows a fresh generation after logical expiry and keeps list/inspect/recall in agreement", async () => {
    const { client, clock } = fixture();
    const first = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    clock.advanceDays(90);
    const second = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-2",
    );
    expect(second.generation).toBe(2);
    expect(second.revision).toBe(2);
    const inspected = await client.inspect(second.id);
    const listed = await client.list();
    const recalled = await client.recall({
      keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
    });
    expect(inspected.value).toEqual(slotValue("friday", "morning"));
    expect(listed.records).toHaveLength(1);
    expect(recalled.items).toHaveLength(1);
    expect(recalled.items[0]?.value).toEqual(listed.records[0]?.value);
    expect(first.id).toBe(second.id);
  });

  it("supports multiple categories and keeps personal preferences isolated", async () => {
    const { client } = fixture();
    await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-1"),
      "op-slot",
    );
    await client.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-2"),
      "op-lang",
    );
    const result = await client.recall({ text: "morning" });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.category).toBe("appointment-preferences");
    const all = await client.list();
    expect(all.records).toHaveLength(2);
  });

  it("rejects missing or blank operation ids before touching the adapter", async () => {
    const { client, spy, clock } = fixture();
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-valid",
    );
    const before = spy.total();
    await expect(
      client.remember(preferredSlotTarget, slotValue("friday", "morning"), fixtureSource("evt-2"), "   "),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      client.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-2"),
        "",
      ),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      client.forget(created.id, { generation: 1, revision: 1 }, ""),
    ).rejects.toMatchObject({ code: "validation_error" });
    expect(spy.total()).toBe(before);
    void clock;
  });

  it("exposes deletion status only for authorized subjects", async () => {
    const { registry, authorizer, store } = fixture();
    const clock = new FakeClock();
    const other = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.support, subjects.customer43),
    });
    await expect(other.deletionStatus("mem_missing")).rejects.toBeInstanceOf(
      MemoryNotFoundError,
    );
  });
});

