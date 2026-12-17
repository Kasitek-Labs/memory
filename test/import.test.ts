import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryNotFoundError, MemoryValidationError, createMemoryClient } from "../src/index.js";
import type { MemoryAuthorizer } from "../src/contracts/store.js";
import { deriveRecordId } from "../src/records/keys.js";
import { createSqliteMemoryStore } from "../src/sqlite/index.js";
import {
  actors,
  createFixtureRegistry,
  fixtureScope,
  fixtureSource,
  identityFor,
  preferredSlotTarget,
  slotValue,
  subjects,
} from "./support/fixtures.js";

const tempPaths: string[] = [];

afterEach(async () => {
  for (const path of tempPaths.splice(0)) {
    await rm(path, { recursive: true, force: true });
  }
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "kasitek-memory-import-"));
  tempPaths.push(dir);
  const store = createSqliteMemoryStore({
    databasePath: join(dir, "memory.sqlite"),
    storeId: "legacy-store",
    digestKey: "legacy-import-test-key",
  });
  const identity = identityFor(actors.dispatch, subjects.customer42);
  const authorizer: MemoryAuthorizer = {
    authorize(request) {
      return {
        operation: request.operation,
        scope: identity.scope,
        actor: identity.actor,
        subject: identity.subject,
        categories: [
          {
            categoryId: "appointment-preferences",
            version: 1,
            sourceVisible: true,
          },
          {
            categoryId: "communication-preferences",
            version: 1,
            sourceVisible: true,
          },
        ],
      };
    },
  };
  const client = createMemoryClient({
    store,
    clock: { now: () => new Date() },
    categories: createFixtureRegistry(),
    authorizer,
    identity,
  });
  return { store, client, identity };
}

describe("offline record snapshot import", () => {
  it("imports an active head and preserves idempotent remember replay", async () => {
    const { store, client, identity } = await setup();
    const now = new Date().toISOString();
    const value = slotValue("thursday", "morning");
    const source = fixtureSource("evt-legacy-1");
    const recordId = deriveRecordId(
      fixtureScope,
      subjects.customer42,
      preferredSlotTarget.category,
      preferredSlotTarget.key,
    );
    const snapshot = {
      scope: identity.scope,
      subject: identity.subject,
      recordId,
      categoryId: preferredSlotTarget.category,
      categoryVersion: 1,
      key: preferredSlotTarget.key,
      generation: 1,
      revision: 1,
      state: "active" as const,
      createdAt: now,
      updatedAt: now,
      current: {
        value,
        source,
        actor: identity.actor,
        recordedAt: now,
        validFrom: now,
        expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      },
      receipt: {
        actor: identity.actor,
        operationId: "legacy-remember-1",
        kind: "remember" as const,
        generation: 1,
        revision: 1,
        createdAt: now,
        replay: { value, source },
      },
    };
    expect(await store.importRecord(snapshot)).toEqual({
      recordId,
      generation: 1,
      revision: 1,
      inserted: true,
    });
    expect(await store.importRecord(snapshot)).toEqual({
      recordId,
      generation: 1,
      revision: 1,
      inserted: false,
    });
    const replay = await client.remember(preferredSlotTarget, value, source, "legacy-remember-1");
    expect(replay).toEqual({
      id: recordId,
      operationId: "legacy-remember-1",
      generation: 1,
      revision: 1,
    });
    expect((await client.inspect(recordId)).value).toEqual(value);
  });

  it("preserves a correction receipt and never recreates forgotten values", async () => {
    const { store, client, identity } = await setup();
    const now = new Date().toISOString();
    const value = { language: "French" };
    const source = fixtureSource("evt-legacy-2");
    const categoryId = "communication-preferences";
    const key = "preferred-language";
    const recordId = deriveRecordId(fixtureScope, subjects.customer42, categoryId, key);
    expect(
      await store.importRecord({
        scope: identity.scope,
        subject: identity.subject,
        recordId,
        categoryId,
        categoryVersion: 1,
        key,
        generation: 1,
        revision: 2,
        state: "active",
        createdAt: now,
        updatedAt: now,
        current: {
          value,
          source,
          actor: identity.actor,
          recordedAt: now,
          validFrom: now,
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        },
        receipt: {
          actor: identity.actor,
          operationId: "legacy-correct-1",
          kind: "correct",
          generation: 1,
          revision: 2,
          createdAt: now,
          replay: { expected: { generation: 1, revision: 1 }, value, source },
        },
      }),
    ).toMatchObject({ inserted: true, revision: 2 });
    const replayed = await client.correct(
      recordId,
      { generation: 1, revision: 1 },
      value,
      source,
      "legacy-correct-1",
    );
    expect(replayed).toEqual({
      id: recordId,
      operationId: "legacy-correct-1",
      generation: 1,
      revision: 2,
    });

    const forgottenId = "mem_forgotten0000000000000000000000";
    await expect(
      store.importRecord({
        scope: identity.scope,
        subject: identity.subject,
        recordId: forgottenId,
        categoryId: preferredSlotTarget.category,
        categoryVersion: 1,
        key: "handover-slot",
        generation: 1,
        revision: 2,
        state: "forgotten",
        createdAt: now,
        updatedAt: now,
        current: {
          value: slotValue("friday", "morning"),
          source,
          actor: identity.actor,
          recordedAt: now,
          validFrom: now,
          expiresAt: now,
        },
      }),
    ).rejects.toBeInstanceOf(MemoryValidationError);

    await store.importRecord({
      scope: identity.scope,
      subject: identity.subject,
      recordId: forgottenId,
      categoryId: preferredSlotTarget.category,
      categoryVersion: 1,
      key: "handover-slot",
      generation: 1,
      revision: 2,
      state: "forgotten",
      createdAt: now,
      updatedAt: now,
      erasedAt: now,
      pendingCleanup: { kind: "forget", attempts: 1, createdAt: now },
      receipt: {
        actor: identity.actor,
        operationId: "legacy-forget-1",
        kind: "forget",
        generation: 1,
        revision: 2,
        status: "pending",
        attempts: 1,
        createdAt: now,
        replay: { expected: { generation: 1, revision: 2 } },
      },
    });
    await expect(client.inspect(forgottenId)).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect(await client.deletionStatus(forgottenId)).toMatchObject({
      id: forgottenId,
      generation: 1,
      revision: 2,
      status: "pending",
      attempts: 1,
    });
    expect(await store.sweep({ now: new Date(Date.now() + 1_000).toISOString() })).toMatchObject({
      processed: 1,
      completed: 1,
    });
    expect(await client.deletionStatus(forgottenId)).toMatchObject({
      status: "complete",
      attempts: 1,
    });
    await store.close();
  });
});
