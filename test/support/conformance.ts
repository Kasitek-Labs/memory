import { describe, expect, it } from "vitest";
import {
  MemoryConflictError,
  MemoryNotFoundError,
  type MemoryStore,
} from "../../src/index.js";
import {
  FakeClock,
  actors,
  customerAppointmentRules,
  fixtureSource,
  preferredLanguageTarget,
  preferredSlotTarget,
  scopeWith,
  slotValue,
  subjects,
} from "./index.js";
import {
  createMemoryFixtureState,
  MemoryFixtureHarness,
  type MemoryTestState,
} from "./harness.js";
import type { TestRule } from "./authorizer.js";
import { fixtureScope } from "./fixtures.js";

export interface MemoryStoreConformanceOptions {
  readonly name: string;
  readonly createStore: () => MemoryStore;
}

type Fixture = MemoryTestState;

function createFixture(
  options: MemoryStoreConformanceOptions,
  overrides: {
    readonly store?: MemoryStore;
    readonly clock?: FakeClock;
    readonly actor?: (typeof actors)[keyof typeof actors];
    readonly subject?: (typeof subjects)[keyof typeof subjects];
    readonly scope?: typeof fixtureScope;
    readonly rules?: readonly TestRule[];
  } = {},
): Fixture {
  return createMemoryFixtureState({
    createStore: options.createStore,
    ...overrides,
  });
}

export function describeMemoryStoreConformance(
  options: MemoryStoreConformanceOptions,
): void {
  describe(`${options.name} conformance`, () => {
    it("resets fixtures through the harness hook to identical empty state and clock", async () => {
      const harness = new MemoryFixtureHarness({
        createStore: options.createStore,
      });
      const first = harness.current;
      expect((await first.client.list()).records).toEqual([]);
      await first.client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-harness-1",
      );
      expect((await first.client.list()).records).toHaveLength(1);

      const reset = harness.reset();
      expect(reset.clock.iso()).toBe("2026-12-13T09:00:00.000Z");
      expect((await reset.client.list()).records).toEqual([]);
      const secondReset = harness.reset();
      expect(secondReset.clock.iso()).toBe(reset.clock.iso());
      expect((await secondReset.client.list()).records).toEqual([]);
    });

    it("starts each fixture empty with an identical clock and isolated state", async () => {
      const first = createFixture(options);
      const second = createFixture(options);
      expect(first.clock.iso()).toBe(second.clock.iso());
      expect((await first.client.list()).records).toEqual([]);
      expect((await second.client.list()).records).toEqual([]);

      await first.client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-1",
      );
      expect((await first.client.list()).records).toHaveLength(1);
      expect((await second.client.list()).records).toEqual([]);

      const fresh = createFixture(options);
      expect((await fresh.client.list()).records).toEqual([]);
    });

    it("supports the explicit preference lifecycle with replay and conflict handling", async () => {
      const { client, clock, store } = createFixture(options);
      const created = await client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-remember",
      );
      expect(created).toMatchObject({ generation: 1, revision: 1 });
      expect(Object.keys(created).sort()).toEqual([
        "generation",
        "id",
        "operationId",
        "revision",
      ]);

      const replay = await client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-remember",
      );
      expect(replay).toEqual(created);

      await expect(
        client.remember(
          preferredSlotTarget,
          slotValue("friday", "morning"),
          fixtureSource("evt-1"),
          "op-remember",
        ),
      ).rejects.toMatchObject({ reason: "operation_reused" });

      const morningBefore = await client.recall({
        keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
        text: "morning",
      });
      expect(morningBefore.items).toHaveLength(1);
      expect(morningBefore.items[0]?.value).toEqual(slotValue("thursday", "morning"));

      const corrected = await client.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-2", "2026-12-13T09:05:00Z"),
        "op-correct",
      );
      expect(corrected).toMatchObject({ generation: 1, revision: 2 });
      const recalled = await client.recall({ text: "morning" });
      expect(recalled.items).toHaveLength(1);
      expect(recalled.items[0]).toMatchObject({
        revision: 2,
        value: slotValue("friday", "morning"),
      });

      const forgot = await client.forget(
        created.id,
        { generation: 1, revision: 2 },
        "op-forget",
      );
      expect(forgot.status).toBe("pending");
      await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
      expect((await client.recall({ text: "morning" })).items).toEqual([]);
      expect((await client.list()).records).toEqual([]);
      expect(await client.forget(created.id, { generation: 1, revision: 2 }, "op-forget")).toEqual(
        forgot,
      );

      if (typeof store.sweep === "function") {
        const report = await store.sweep({ now: clock.iso() });
        expect(report.completed).toBeGreaterThanOrEqual(1);
        expect((await client.deletionStatus(created.id)).status).toBe("complete");
      }
      await expect(
        client.correct(
          created.id,
          { generation: 1, revision: 2 },
          slotValue("monday", "morning"),
          fixtureSource("evt-3"),
          "op-closed-correct",
        ),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);

      const fresh = await client.remember(
        preferredSlotTarget,
        slotValue("monday", "morning"),
        fixtureSource("evt-4"),
        "op-fresh",
      );
      expect(fresh).toMatchObject({ id: created.id, generation: 2, revision: 3 });
      expect((await client.inspect(fresh.id)).value).toEqual(slotValue("monday", "morning"));
    });

    it("produces exactly one winner for simultaneous corrections", async () => {
      const { client } = createFixture(options);
      const created = await client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-1",
      );
      const results = await Promise.allSettled([
        client.correct(
          created.id,
          { generation: 1, revision: 1 },
          slotValue("friday", "morning"),
          fixtureSource("evt-2"),
          "op-left",
        ),
        client.correct(
          created.id,
          { generation: 1, revision: 1 },
          slotValue("friday", "evening"),
          fixtureSource("evt-3"),
          "op-right",
        ),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected).toBeDefined();
      if (rejected?.status === "rejected") {
        expect(rejected.reason).toBeInstanceOf(MemoryConflictError);
      }
      expect((await client.inspect(created.id)).revision).toBe(2);
    });

    it("clones inputs and outputs and never returns content in receipts", async () => {
      const { client } = createFixture(options);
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
      expect((await client.inspect(created.id)).value).toEqual(
        slotValue("thursday", "morning"),
      );
      expect(JSON.stringify(created)).not.toContain("thursday");
      expect(JSON.stringify(created)).not.toContain("evt-1");
    });

    it("hides expired records immediately even when the sweeper is paused", async () => {
      const { client, clock, store } = createFixture(options);
      const created = await client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-1",
      );
      clock.advanceDays(89);
      expect((await client.inspect(created.id)).revision).toBe(1);
      clock.advanceDays(1);
      await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
      expect((await client.recall({ text: "morning" })).items).toEqual([]);
      expect((await client.list()).records).toEqual([]);
      if (typeof store.sweep === "function") {
        await store.sweep({ now: clock.iso() });
      }
      await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
      const fresh = await client.remember(
        preferredSlotTarget,
        slotValue("friday", "morning"),
        fixtureSource("evt-2"),
        "op-2",
      );
      expect(fresh.generation).toBe(2);
      expect(fresh.revision).toBe(2);
    });

    it("rejects backdated corrections and stale expected versions", async () => {
      const { client } = createFixture(options);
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
      expect((await client.inspect(created.id)).value).toEqual(
        slotValue("thursday", "morning"),
      );
    });

    it("isolates tenants, environments and subjects with the same logical key", async () => {
      const { client, clock, store } = createFixture(options);
      const created = await client.remember(
        preferredSlotTarget,
        slotValue("friday", "morning"),
        fixtureSource("evt-1"),
        "op-1",
      );
      const otherTenant = createFixture(options, {
        store,
        clock,
        scope: scopeWith({ tenantId: "south" }),
        actor: actors.dispatch,
        subject: subjects.customer42,
      });
      // The other tenant has a policy but no record of its own yet.
      expect((await otherTenant.client.recall({ text: "morning" })).items).toEqual([]);
      await expect(otherTenant.client.inspect(created.id)).rejects.toBeInstanceOf(
        MemoryNotFoundError,
      );
      const tenantRecord = await otherTenant.client.remember(
        preferredSlotTarget,
        slotValue("monday", "morning"),
        fixtureSource("evt-south"),
        "op-south",
      );
      expect(tenantRecord.id).not.toBe(created.id);
      expect((await client.inspect(created.id)).value).toEqual(
        slotValue("friday", "morning"),
      );

      const production = createFixture(options, {
        store,
        clock,
        scope: scopeWith({ environment: "production" }),
        actor: actors.dispatch,
        subject: subjects.customer42,
      });
      const productionRecord = await production.client.remember(
        preferredSlotTarget,
        slotValue("monday", "morning"),
        fixtureSource("evt-prod"),
        "op-prod",
      );
      expect(productionRecord.id).not.toBe(created.id);

      const otherCustomer = createFixture(options, {
        store,
        clock,
        actor: actors.unrelated,
        subject: subjects.customer43,
      });
      expect((await otherCustomer.client.list()).records).toEqual([]);
    });

    it("permanently fences records expired by a shortened policy retention window", async () => {
      const { client, clock, authorizer } = createFixture(options);
      const created = await client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-retention-1",
      );
      clock.advanceDays(5);
      authorizer.removeRules((rule) => rule.actor.id === actors.dispatch.id);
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

      authorizer.removeRules((rule) => rule.actor.id === actors.dispatch.id);
      authorizer.rules.push(...customerAppointmentRules(actors.dispatch));
      await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
      expect((await client.list()).records).toEqual([]);
      const fresh = await client.remember(
        preferredSlotTarget,
        slotValue("friday", "morning"),
        fixtureSource("evt-2"),
        "op-retention-2",
      );
      expect(fresh.generation).toBe(2);
      expect((await client.inspect(fresh.id)).value).toEqual(slotValue("friday", "morning"));
    });

    it("keeps ranking deterministic across insertion order and explicit vs lexical order", async () => {
      const run = async (reversed: boolean) => {
        const fixture = createFixture(options);
        const older = [
          preferredSlotTarget,
          slotValue("thursday", "morning"),
          fixtureSource("evt-older"),
          "op-slot",
        ] as const;
        const newer = [
          preferredLanguageTarget,
          { language: "Morning English" },
          fixtureSource("evt-newer"),
          "op-lang",
        ] as const;
        fixture.clock.advance(1000);
        const writes = reversed ? [newer, older] : [older, newer];
        for (const [target, value, source, operationId] of writes) {
          await fixture.client.remember(target, value, source, operationId);
        }
        const page = await fixture.client.recall({ text: "morning" });
        return {
          ids: page.items.map((item) => item.id),
          reasons: page.items.map((item) => item.reasonCode),
          formatted: page.formatted,
          tokens: page.estimatedTokens,
        };
      };
      const left = await run(false);
      const right = await run(true);
      expect(left).toEqual(right);
      expect(left.ids).toHaveLength(2);
    });
  });
}

export function createConformanceStore(): MemoryStore {
  return createInMemoryMemoryStore();
}
