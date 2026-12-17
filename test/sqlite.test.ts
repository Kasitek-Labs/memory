import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
  createMemoryClient,
} from "../src/index.js";
import {
  createSqliteMemoryStore,
  runSqliteMigrations,
  type SqliteMemoryStore,
} from "../src/sqlite/index.js";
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
import { describeMemoryStoreConformance } from "./support/conformance.js";

const tempDirs: string[] = [];

function newDatabasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "kasitek-memory-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "memory.sqlite");
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describeMemoryStoreConformance({
  name: "SqliteMemoryStore",
  createStore: () => createSqliteMemoryStore({ databasePath: newDatabasePath() }),
});

function fixtureFor(store: SqliteMemoryStore, clock = new FakeClock()) {
  const registry = createFixtureRegistry();
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
  });
  return { clock, registry, authorizer, client };
}

describe("SQLite persistent adapter specifics", () => {
  it("reopens a real file and keeps receipts, digest key and records across restart", async () => {
    const databasePath = newDatabasePath();
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    let store = createSqliteMemoryStore({ databasePath });
    let fixture = fixtureFor(store, clock);
    const created = await fixture.client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1", "2026-12-13T08:59:00Z"),
      "op-remember",
    );
    await store.close();
    const mode = statSync(databasePath).mode & 0o777;
    expect(mode).toBe(0o600);

    store = createSqliteMemoryStore({ databasePath });
    fixture = fixtureFor(store, clock);
    expect((await fixture.client.inspect(created.id)).value).toEqual(
      slotValue("thursday", "morning"),
    );
    const replay = await fixture.client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1", "2026-12-13T08:59:00Z"),
      "op-remember",
    );
    expect(replay).toEqual(created);
    const corrected = await fixture.client.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "morning"),
      fixtureSource("evt-2", "2026-12-13T09:05:00Z"),
      "op-correct",
    );
    expect(corrected.revision).toBe(2);
    expect((await fixture.client.recall({ text: "morning" })).items[0]?.value).toEqual(
      slotValue("friday", "morning"),
    );
    await store.close();
  });

  it("serializes two connections racing on one revision to exactly one winner", async () => {
    const databasePath = newDatabasePath();
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const authorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const identity = identityFor(actors.dispatch, subjects.customer42, {
      agentId: "dispatch",
    });
    const storeOne = createSqliteMemoryStore({
      databasePath,
      busyTimeoutMs: 3000,
      retryAttempts: 10,
    });
    const storeTwo = createSqliteMemoryStore({
      databasePath,
      busyTimeoutMs: 3000,
      retryAttempts: 10,
    });
    const first = createMemoryClient({
      store: storeOne,
      clock,
      categories: registry,
      authorizer,
      identity,
    });
    const second = createMemoryClient({
      store: storeTwo,
      clock,
      categories: registry,
      authorizer,
      identity,
    });
    const created = await first.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-seed",
    );
    const results = await Promise.allSettled([
      first.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-2"),
        "op-one",
      ),
      second.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "evening"),
        fixtureSource("evt-3"),
        "op-two",
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected") {
      expect(rejected.reason).toBeInstanceOf(MemoryConflictError);
      expect((rejected.reason as MemoryConflictError).reason).toBe("stale_version");
    }
    const inspected = await first.inspect(created.id);
    expect(inspected.revision).toBe(2);
    expect([
      slotValue("friday", "morning"),
      slotValue("friday", "evening"),
    ]).toContainEqual(inspected.value);
    await storeOne.close();
    await storeTwo.close();
  });

  it("retries failed cleanup without restoring visibility and preserves a new generation", async () => {
    const databasePath = newDatabasePath();
    const clock = new FakeClock();
    let failCleanup = true;
    const store = createSqliteMemoryStore({
      databasePath,
      cleanup: () => {
        if (failCleanup) throw new Error("cleanup interrupted");
      },
    });
    const { client } = fixtureFor(store, clock);
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-remember",
    );
    await client.forget(created.id, { generation: 1, revision: 1 }, "op-forget");
    const failedSweep = await store.sweep({ now: clock.iso() });
    expect(failedSweep).toMatchObject({ processed: 1, completed: 0, failed: 1 });
    expect(await client.deletionStatus(created.id)).toMatchObject({
      status: "failed-retryable",
      attempts: 1,
    });
    await expect(client.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect((await client.recall({ text: "morning" })).items).toEqual([]);

    const fresh = await client.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-fresh",
    );
    expect(fresh.generation).toBe(2);
    failCleanup = false;
    const retried = await store.sweep({ now: clock.iso() });
    expect(retried).toMatchObject({ processed: 1, completed: 1, failed: 0 });
    expect(await client.deletionStatus(created.id)).toMatchObject({
      status: "complete",
      attempts: 1,
    });
    expect((await client.inspect(fresh.id)).value).toEqual(
      slotValue("friday", "morning"),
    );
    await store.close();

    const raw = new DatabaseSync(databasePath);
    try {
      const oldGeneration = raw
        .prepare("SELECT COUNT(*) AS count FROM revisions WHERE generation = 1")
        .get() as { count: number };
      const newGeneration = raw
        .prepare("SELECT COUNT(*) AS count FROM revisions WHERE generation = 2")
        .get() as { count: number };
      expect(Number(oldGeneration.count)).toBe(0);
      expect(Number(newGeneration.count)).toBe(1);
    } finally {
      raw.close();
    }
  });

  it("restores a pre-forget backup offline, replays erasure markers twice and blocks missing intervals", async () => {
    const databasePath = newDatabasePath();
    const backupPath = newDatabasePath();
    const restorePath = newDatabasePath();
    const clock = new FakeClock();
    let store = createSqliteMemoryStore({ databasePath });
    let fixture = fixtureFor(store, clock);
    const canary = "CANARY_RESTORE_VALUE_7f31";
    const created = await fixture.client.remember(
      preferredLanguageTarget,
      { language: canary },
      fixtureSource("evt-canary"),
      "op-canary",
    );
    await store.close();
    copyFileSync(databasePath, backupPath);

    store = createSqliteMemoryStore({ databasePath });
    fixture = fixtureFor(store, clock);
    await fixture.client.forget(created.id, { generation: 1, revision: 1 }, "op-forget");
    const sweep = await store.sweep({ now: clock.iso() });
    expect(sweep.completed).toBe(1);
    const journal = await store.exportErasures();
    expect(journal.checkpoint).toBeGreaterThanOrEqual(1);
    expect(journal.markers).toHaveLength(1);
    expect(journal.markers[0]).toMatchObject({
      eventId: 1,
      recordId: created.id,
      generation: 1,
    });
    await store.close();

    copyFileSync(backupPath, restorePath);
    const restored = createSqliteMemoryStore({ databasePath: restorePath });
    const restoredFixture = fixtureFor(restored, clock);
    expect((await restoredFixture.client.inspect(created.id)).value).toEqual({
      language: canary,
    });
    const beforeApply = await restored.verifyRestore(journal);
    expect(beforeApply.verified).toBe(false);
    expect(beforeApply.problems.join(" ")).toMatch(/not applied|value copies/);
    const applied = await restored.applyErasureJournal(journal);
    expect(applied).toEqual({ applied: 1, checkpoint: journal.checkpoint });
    const reapplied = await restored.applyErasureJournal(journal);
    expect(reapplied.applied).toBe(0);
    const verified = await restored.verifyRestore(journal);
    expect(verified).toMatchObject({
      verified: true,
      checkpoint: journal.checkpoint,
      markerCount: 1,
      appliedMarkers: 1,
      remainingValues: 0,
    });
    await expect(restoredFixture.client.inspect(created.id)).rejects.toBeInstanceOf(
      MemoryNotFoundError,
    );
    await restored.close();

    const raw = new DatabaseSync(restorePath);
    try {
      const remaining = raw
        .prepare("SELECT COUNT(*) AS count FROM revisions WHERE value_json LIKE ?")
        .get(`%${canary}%`) as { count: number };
      expect(Number(remaining.count)).toBe(0);
    } finally {
      raw.close();
    }

    const baseMarker = journal.markers[0]!;
    const missingInterval = {
      sinceEventId: 0,
      checkpoint: 3,
      markers: [
        { ...baseMarker, eventId: 1 },
        { ...baseMarker, eventId: 3 },
      ],
    };
    const badVerification = await restored.verifyRestore(missingInterval);
    expect(badVerification.verified).toBe(false);
    expect(badVerification.problems.join(" ")).toMatch(/missing journal interval/);
    await expect(restored.applyErasureJournal(missingInterval)).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
  });

  it("rejects a revision referencing a different partition through the composite foreign key", async () => {
    const databasePath = newDatabasePath();
    const store = createSqliteMemoryStore({ databasePath });
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const authorizer = new TestAuthorizer({
      rules: [
        ...customerAppointmentRules(actors.dispatch, undefined, subjects.customer42),
        ...customerAppointmentRules(actors.unrelated, undefined, subjects.customer43),
      ],
    });
    const first = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
    });
    const second = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.unrelated, subjects.customer43),
    });
    const one = await first.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    await second.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-2",
    );
    const raw = new DatabaseSync(databasePath);
    try {
      const partitions = raw
        .prepare(
          "SELECT partition_id, subject_id FROM partitions ORDER BY subject_id",
        )
        .all() as Array<{ partition_id: number; subject_id: string }>;
      expect(partitions).toHaveLength(2);
      const c42Partition = partitions.find((row) => row.subject_id === "c42")!;
      const c43Partition = partitions.find((row) => row.subject_id === "c43")!;
      expect(() =>
        raw
          .prepare(
            `INSERT INTO revisions(partition_id, record_id, generation, revision, category_version,
               value_json, source_json, actor_json, recorded_at, valid_from, valid_to, expires_at)
             VALUES (?, ?, 1, 2, 1, '{}', '{}', '{}', ?, ?, NULL, ?)`,
          )
          .run(
            c43Partition.partition_id,
            one.id,
            "2026-12-13T09:00:00.000Z",
            "2026-12-13T09:00:00.000Z",
            "2027-03-13T09:00:00.000Z",
          ),
      ).toThrow();
      expect(c42Partition.partition_id).not.toBe(c43Partition.partition_id);
    } finally {
      raw.close();
    }
    await store.close();
  });

  it("rolls back a failed migration inside its transaction", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(() =>
        runSqliteMigrations(db, [
          {
            version: 1,
            name: "broken",
            sql: "CREATE TABLE partial_table(value TEXT); SELECT * FROM missing_table;",
          },
        ]),
      ).toThrow();
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'schema_migrations'",
        )
        .all() as Array<{ name: string }>;
      expect(tables).toEqual([]);
      const versions = db
        .prepare("SELECT COUNT(*) AS count FROM schema_migrations")
        .get() as { count: number };
      expect(Number(versions.count)).toBe(0);
    } finally {
      db.close();
    }
  });
});
