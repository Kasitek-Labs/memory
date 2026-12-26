import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryStoreUnavailableError,
  MemoryValidationError,
  createInMemoryMemoryStore,
  createMemoryClient,
  type MemoryStore,
} from "../src/index.js";
import type { SqlSession, SqlValue } from "../src/adapters/sql-driver.js";
import {
  POSTGRES_MIGRATIONS,
  PostgresMemoryStore,
  createPostgresMemoryStore,
  runPostgresMigrations,
} from "../src/postgres/index.js";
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

const POSTGRES_URL = process.env.MEMORY_TEST_POSTGRES_URL;
const describePostgres = POSTGRES_URL ? describe : describe.skip;
const { Pool } = pg;

const schemas: string[] = [];
const stores: PostgresMemoryStore[] = [];

function uniqueSchema(prefix = "mem_test"): string {
  const schema = `${prefix}_${randomBytes(6).toString("hex")}`;
  schemas.push(schema);
  return schema;
}

function newStore(
  schema: string,
  options: Partial<Parameters<typeof createPostgresMemoryStore>[0]> = {},
): PostgresMemoryStore {
  if (!POSTGRES_URL) throw new Error("MEMORY_TEST_POSTGRES_URL is required");
  const store = createPostgresMemoryStore({
    connectionString: POSTGRES_URL,
    schema,
    autoMigrate: true,
    ...options,
  });
  stores.push(store);
  return store;
}

class PausingPostgresMemoryStore extends PostgresMemoryStore {
  pauseNextHeadRead?: () => Promise<void>;

  protected override async withTransaction<T>(
    fn: (tx: SqlSession) => Promise<T>,
  ): Promise<T> {
    if (!this.pauseNextHeadRead) return super.withTransaction(fn);
    return super.withTransaction(async (tx) => {
      let paused = false;
      const wrapped: SqlSession = {
        queryRows: async <Row extends Record<string, unknown>>(
          sql: string,
          params: readonly SqlValue[] = [],
        ) => {
          const rows = await tx.queryRows<Row>(sql, params);
          if (
            !paused &&
            sql.includes("FROM heads WHERE partition_id = ? AND record_id = ?")
          ) {
            const hook = this.pauseNextHeadRead;
            if (hook) {
              this.pauseNextHeadRead = undefined;
              paused = true;
              await hook();
            }
          }
          return rows;
        },
        execute: async (sql, params = []) => tx.execute(sql, params),
        lock: async (key, namespace) => tx.lock(key, namespace),
      };
      return fn(wrapped);
    });
  }
}

function newPausingStore(schema: string): PausingPostgresMemoryStore {
  if (!POSTGRES_URL) throw new Error("MEMORY_TEST_POSTGRES_URL is required");
  const store = new PausingPostgresMemoryStore({
    connectionString: POSTGRES_URL,
    schema,
    autoMigrate: true,
  });
  stores.push(store);
  return store;
}

async function withPool<T>(fn: (pool: InstanceType<typeof Pool>) => Promise<T>): Promise<T> {
  if (!POSTGRES_URL) throw new Error("MEMORY_TEST_POSTGRES_URL is required");
  const pool = new Pool({ connectionString: POSTGRES_URL, max: 2 });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

function fixtureFor(store: PostgresMemoryStore, clock = new FakeClock()) {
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

afterAll(async () => {
  for (const store of stores) {
    await store.close().catch(() => undefined);
  }
  if (POSTGRES_URL && schemas.length > 0) {
    await withPool(async (pool) => {
      for (const schema of schemas) {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    });
  }
});

if (POSTGRES_URL) {
  describeMemoryStoreConformance({
    name: "PostgresMemoryStore",
    createStore: () => newStore(uniqueSchema()),
  });
}

describePostgres("PostgreSQL migrations and constraints", () => {
  it("upgrades a clean schema once, converges concurrent runners and rolls back failed migrations", async () => {
    await withPool(async (pool) => {
      const schema = uniqueSchema();
      expect(await runPostgresMigrations(pool, { schema })).toEqual({ applied: ["1"] });
      expect(await runPostgresMigrations(pool, { schema })).toEqual({ applied: [] });

      const concurrentSchema = uniqueSchema();
      const [left, right] = await Promise.all([
        runPostgresMigrations(pool, { schema: concurrentSchema }),
        runPostgresMigrations(pool, { schema: concurrentSchema }),
      ]);
      expect([...left.applied, ...right.applied].sort()).toEqual(["1"]);
      const applied = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${concurrentSchema}".schema_migrations`,
      );
      expect(Number(applied.rows[0]?.count)).toBe(1);

      const failedSchema = uniqueSchema();
      await expect(
        runPostgresMigrations(pool, {
          schema: failedSchema,
          migrations: [
            {
              version: 1,
              name: "broken",
              sql: "CREATE TABLE partial_table(value TEXT); SELECT * FROM missing_table;",
            },
          ],
        }),
      ).rejects.toThrow();
      const partial = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass($1) AS reg",
        [`${failedSchema}.partial_table`],
      );
      expect(partial.rows[0]?.reg).toBeNull();
      const versions = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${failedSchema}".schema_migrations`,
      );
      expect(Number(versions.rows[0]?.count)).toBe(0);
    });
  });

  it("rejects a revision referencing a different partition through the composite foreign key", async () => {
    const schema = uniqueSchema();
    const store = newStore(schema);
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
    await withPool(async (pool) => {
      const partitions = await pool.query<{ partition_id: number; subject_id: string }>(
        `SELECT partition_id, subject_id FROM "${schema}".partitions ORDER BY subject_id`,
      );
      const c42 = partitions.rows.find((row) => row.subject_id === "c42")!;
      const c43 = partitions.rows.find((row) => row.subject_id === "c43")!;
      await expect(
        pool.query(
          `INSERT INTO "${schema}".revisions(partition_id, record_id, generation, revision,
             category_version, value_json, source_json, actor_json, recorded_at, valid_from, valid_to, expires_at)
           VALUES ($1, $2, 1, 2, 1, '{}', '{}', '{}', '2026-12-13T09:00:00.000Z',
             '2026-12-13T09:00:00.000Z', NULL, '2027-03-13T09:00:00.000Z')`,
          [c43.partition_id, one.id],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      expect(c42.partition_id).not.toBe(c43.partition_id);
    });
  });
});

describePostgres("PostgreSQL atomic persistence and recovery", () => {
  it("retains records and receipts across a new pool and replay after restart", async () => {
    const schema = uniqueSchema();
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    let store = newStore(schema);
    let fixture = fixtureFor(store, clock);
    const created = await fixture.client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-remember",
    );
    await store.close();

    store = newStore(schema);
    fixture = fixtureFor(store, clock);
    const inspected = await fixture.client.inspect(created.id);
    expect(inspected.value).toEqual(slotValue("thursday", "morning"));
    const replay = await fixture.client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-remember",
    );
    expect(replay).toEqual(created);
  });

  it("rolls back both value and receipt when the transaction fails before commit", async () => {
    const schema = uniqueSchema();
    const store = newStore(schema);
    const clock = new FakeClock();
    const { client } = fixtureFor(store, clock);
    await store.migrate();
    await withPool(async (pool) => {
      await pool.query(`
        CREATE FUNCTION "${schema}".fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.operation_id = 'op-fail' THEN
            RAISE EXCEPTION 'injected failure';
          END IF;
          RETURN NEW;
        END
        $$
      `);
      await pool.query(`
        CREATE TRIGGER fail_receipt_trigger BEFORE INSERT ON "${schema}".receipts
        FOR EACH ROW EXECUTE FUNCTION "${schema}".fail_receipt()
      `);
    });
    await expect(
      client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-fail",
      ),
    ).rejects.toBeInstanceOf(MemoryStoreUnavailableError);
    expect((await client.list()).records).toEqual([]);
    await withPool(async (pool) => {
      const heads = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".heads`,
      );
      const revisions = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".revisions`,
      );
      const receipts = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".receipts`,
      );
      expect(Number(heads.rows[0]?.count)).toBe(0);
      expect(Number(revisions.rows[0]?.count)).toBe(0);
      expect(Number(receipts.rows[0]?.count)).toBe(0);
    });
    const succeeded = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-ok",
    );
    expect(succeeded.revision).toBe(1);
  });

  it("serializes two pools racing on one revision to one winner", async () => {
    const schema = uniqueSchema();
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const authorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const identity = identityFor(actors.dispatch, subjects.customer42, {
      agentId: "dispatch",
    });
    const storeOne = newStore(schema);
    const storeTwo = newStore(schema);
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
    expect((await first.inspect(created.id)).revision).toBe(2);
  });

  it("does not expire a newer revision when inspect reads a stale head during correction", async () => {
    const schema = uniqueSchema();
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const authorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const identity = identityFor(actors.dispatch, subjects.customer42, {
      agentId: "dispatch",
    });
    const pausingStore = newPausingStore(schema);
    const otherStore = newStore(schema);
    const slow = createMemoryClient({
      store: pausingStore,
      clock,
      categories: registry,
      authorizer,
      identity,
    });
    const fast = createMemoryClient({
      store: otherStore,
      clock,
      categories: registry,
      authorizer,
      identity,
    });
    const created = await slow.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-seed",
    );

    let markHeadRead!: () => void;
    const headRead = new Promise<void>((resolve) => {
      markHeadRead = resolve;
    });
    let releaseHeadRead!: () => void;
    const headReadGate = new Promise<void>((resolve) => {
      releaseHeadRead = resolve;
    });
    pausingStore.pauseNextHeadRead = async () => {
      markHeadRead();
      await headReadGate;
    };

    const staleCorrection = slow.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "morning"),
      fixtureSource("evt-2"),
      "op-stale",
    );
    await headRead;
    try {
      const winner = await fast.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "evening"),
        fixtureSource("evt-3"),
        "op-winner",
      );
      expect(winner).toMatchObject({ id: created.id, generation: 1, revision: 2 });
    } finally {
      releaseHeadRead();
    }

    const loser = await staleCorrection.then(
      () => {
        throw new Error("expected the stale correction to be rejected");
      },
      (error: unknown) => error,
    );
    expect(loser).toBeInstanceOf(MemoryConflictError);
    expect((loser as MemoryConflictError).reason).toBe("stale_version");
    const inspected = await slow.inspect(created.id);
    expect(inspected.revision).toBe(2);
    expect(inspected.value).toEqual(slotValue("friday", "evening"));
    await withPool(async (pool) => {
      const head = await pool.query<{ state: string; revision: number }>(
        `SELECT state, revision FROM "${schema}".heads WHERE record_id = $1`,
        [created.id],
      );
      expect(head.rows[0]).toMatchObject({ state: "active", revision: 2 });
    });
  });

  it("retries failed cleanup, enforces leases and preserves a new generation", async () => {
    const schema = uniqueSchema();
    const clock = new FakeClock();
    let failCleanup = true;
    const store = newStore(schema, {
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

    // Simulate a crashed worker holding an unexpired lease.
    const future = new Date(clock.now().getTime() + 120_000).toISOString();
    const past = new Date(clock.now().getTime() - 1000).toISOString();
    await withPool(async (pool) => {
      await pool.query(
        `UPDATE "${schema}".cleanup SET lease_until = $1 WHERE record_id = $2`,
        [future, created.id],
      );
    });
    expect(await store.sweep({ now: clock.iso() })).toMatchObject({ processed: 0 });
    await withPool(async (pool) => {
      await pool.query(
        `UPDATE "${schema}".cleanup SET lease_until = $1 WHERE record_id = $2`,
        [past, created.id],
      );
    });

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
    expect((await client.inspect(fresh.id)).value).toEqual(
      slotValue("friday", "morning"),
    );
    expect(await client.deletionStatus(created.id)).toMatchObject({
      status: "complete",
      attempts: 1,
    });
    await withPool(async (pool) => {
      const oldGeneration = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".revisions WHERE generation = 1`,
      );
      const newGeneration = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${schema}".revisions WHERE generation = 2`,
      );
      expect(Number(oldGeneration.rows[0]?.count)).toBe(0);
      expect(Number(newGeneration.rows[0]?.count)).toBe(1);
    });
  });

  it("matches the reference adapter on the worked recall fixture", async () => {
    const schema = uniqueSchema();
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    const pgStore = newStore(schema);
    const memoryStore = createInMemoryMemoryStore();
    const registry = createFixtureRegistry();
    const seed = async (store: MemoryStore) => {
      const authorizer = new TestAuthorizer({
        rules: [
          ...customerAppointmentRules(actors.dispatch, undefined, subjects.customer42),
          ...customerAppointmentRules(actors.unrelated, undefined, subjects.customer43),
        ],
      });
      const c42 = createMemoryClient({
        store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
      });
      const c43 = createMemoryClient({
        store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.unrelated, subjects.customer43),
      });
      await c42.remember(
        preferredSlotTarget,
        slotValue("friday", "morning"),
        fixtureSource("evt-slot"),
        "op-slot",
      );
      await c42.remember(
        preferredLanguageTarget,
        { language: "English" },
        fixtureSource("evt-lang"),
        "op-lang",
      );
      await c43.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-c43"),
        "op-c43",
      );
      return c42;
    };
    const pgClient = await seed(pgStore);
    const memoryClient = await seed(memoryStore);
    const query = {
      keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
      text: "morning",
    };
    const left = await memoryClient.recall(query);
    const right = await pgClient.recall(query);
    expect(right).toEqual(left);
    const miss = { text: "unmatched-term" };
    expect(await pgClient.recall(miss)).toEqual(await memoryClient.recall(miss));

    // A forget committed alongside candidate selection leaves no stale recall afterwards.
    const pgRecord = (await pgClient.list()).records.find(
      (record) => record.category === "appointment-preferences",
    )!;
    await Promise.allSettled([
      pgClient.recall({ text: "morning" }),
      pgClient.forget(
        pgRecord.id,
        { generation: pgRecord.generation, revision: pgRecord.revision },
        "op-concurrent-forget",
      ),
    ]);
    expect((await pgClient.recall({ text: "morning" })).items).toEqual([]);
    await expect(pgClient.inspect(pgRecord.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
  });

  it("restores a pre-forget backup, replays erasure markers twice and blocks missing intervals", async () => {
    const schema = uniqueSchema();
    const backupSchema = uniqueSchema("mem_backup");
    const restoreSchema = uniqueSchema("mem_restore");
    const clock = new FakeClock();
    const store = newStore(schema);
    const fixture = fixtureFor(store, clock);
    const canary = "CANARY_PG_RESTORE_VALUE_9c42";
    const created = await fixture.client.remember(
      preferredLanguageTarget,
      { language: canary },
      fixtureSource("evt-canary"),
      "op-canary",
    );

    await withPool(async (pool) => {
      await pool.query(`CREATE SCHEMA "${backupSchema}"`);
      for (const table of [
        "meta",
        "partitions",
        "heads",
        "revisions",
        "receipts",
        "cleanup",
        "erasures",
      ]) {
        await pool.query(
          `CREATE TABLE "${backupSchema}"."${table}" AS TABLE "${schema}"."${table}"`,
        );
      }
    });

    await fixture.client.forget(created.id, { generation: 1, revision: 1 }, "op-forget");
    expect((await store.sweep({ now: clock.iso() })).completed).toBe(1);
    const journal = await store.exportErasures();
    expect(journal.checkpoint).toBeGreaterThanOrEqual(1);
    expect(journal.markers).toHaveLength(1);
    expect(journal.markers[0]).toMatchObject({ eventId: 1, recordId: created.id, generation: 1 });

    await withPool(async (pool) => {
      await runPostgresMigrations(pool, { schema: restoreSchema });
      for (const table of [
        "meta",
        "partitions",
        "heads",
        "revisions",
        "receipts",
        "cleanup",
        "erasures",
      ]) {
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
    });

    const restored = newStore(restoreSchema);
    const restoredFixture = fixtureFor(restored, clock);
    expect((await restoredFixture.client.inspect(created.id)).value).toEqual({
      language: canary,
    });
    const beforeApply = await restored.verifyRestore(journal);
    expect(beforeApply.verified).toBe(false);
    expect(beforeApply.problems.join(" ")).toMatch(/not applied|value copies/);
    expect(await restored.applyErasureJournal(journal)).toEqual({
      applied: 1,
      checkpoint: journal.checkpoint,
    });
    expect((await restored.applyErasureJournal(journal)).applied).toBe(0);
    expect(await restored.verifyRestore(journal)).toMatchObject({
      verified: true,
      checkpoint: journal.checkpoint,
      markerCount: 1,
      appliedMarkers: 1,
      remainingValues: 0,
    });
    await expect(restoredFixture.client.inspect(created.id)).rejects.toBeInstanceOf(
      MemoryNotFoundError,
    );
    await withPool(async (pool) => {
      const remaining = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM "${restoreSchema}".revisions WHERE value_json LIKE $1`,
        [`%${canary}%`],
      );
      expect(Number(remaining.rows[0]?.count)).toBe(0);
      const plan = await pool.query(
        `EXPLAIN (FORMAT JSON) SELECT * FROM "${restoreSchema}".heads WHERE partition_id = 1 AND state = 'active'`,
      );
      expect(plan.rows.length).toBeGreaterThan(0);
    });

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

  it("reports typed unavailable errors for a missing or unreachable store", async () => {
    expect(() => createPostgresMemoryStore({ schema: "memory" })).toThrow(
      MemoryStoreUnavailableError,
    );
    const store = createPostgresMemoryStore({
      connectionString: "postgres://memory:memory@127.0.0.1:1/memory",
      schema: uniqueSchema(),
      autoMigrate: true,
      connectionTimeoutMillis: 150,
      retryAttempts: 1,
      retryDelayMs: 1,
    });
    stores.push(store);
    const clock = new FakeClock();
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
    await expect(
      client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-unavailable",
      ),
    ).rejects.toBeInstanceOf(MemoryStoreUnavailableError);
  });

  it("throws a typed error when autoMigrate is disabled and migrations have not run", async () => {
    const schema = uniqueSchema();
    const store = newStore(schema, { autoMigrate: false });
    await expect(store.list({
      authorized: {
        operation: "list",
        scope: { tenantId: "north", projectId: "ops", environment: "test", namespace: "field" },
        actor: actors.dispatch,
        subject: subjects.customer42,
        categories: [],
      },
      now: new Date().toISOString(),
      candidateLimit: 10,
    })).rejects.toBeInstanceOf(MemoryStoreUnavailableError);
    expect(await store.migrate()).toEqual({ applied: ["1"] });
    const list = await store.list({
      authorized: {
        operation: "list",
        scope: { tenantId: "north", projectId: "ops", environment: "test", namespace: "field" },
        actor: actors.dispatch,
        subject: subjects.customer42,
        categories: [],
      },
      now: new Date().toISOString(),
      candidateLimit: 10,
    });
    expect(list.records).toEqual([]);
  });
});

void POSTGRES_MIGRATIONS;
