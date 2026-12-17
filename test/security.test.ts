import { describe, expect, it } from "vitest";
import {
  MemoryAuthorizationError,
  MemoryNotFoundError,
  MemoryStoreUnavailableError,
  MemoryValidationError,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "../src/index.js";
import {
  FakeClock,
  TestAuthorizer,
  actors,
  createFixtureRegistry,
  customerAppointmentRules,
  fixtureScope,
  fixtureSource,
  identityFor,
  preferredLanguageTarget,
  preferredSlotTarget,
  scopeWith,
  slotValue,
  subjects,
} from "./support/index.js";
import { createSpyStore } from "./support/spy.js";

function setup() {
  const clock = new FakeClock();
  const registry = createFixtureRegistry();
  const inner = createInMemoryMemoryStore();
  const spy = createSpyStore(inner);
  const authorizer = new TestAuthorizer({
    rules: customerAppointmentRules(actors.dispatch),
  });
  const dispatch = createMemoryClient({
    store: spy.store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actors.dispatch, subjects.customer42, { agentId: "dispatch" }),
  });
  return { clock, registry, inner, spy, authorizer, dispatch };
}

describe("MEM-07 scoped authorization and isolation", () => {
  it("refuses a client without a complete verified identity before any store call", () => {
    const { spy, registry, clock, authorizer } = setup();
    expect(() =>
      createMemoryClient({
        store: spy.store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, { type: "customer", id: "" }),
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      createMemoryClient({
        store: spy.store,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42, {
          scope: { ...fixtureScope, tenantId: "" },
        }),
      }),
    ).toThrow(MemoryValidationError);
    expect(spy.total()).toBe(0);
  });

  it("fails closed with a typed denial when the authorizer is unavailable", async () => {
    const { spy, registry, clock, authorizer } = setup();
    authorizer.unavailable = true;
    const client = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    await expect(
      client.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-1"),
        "op-1",
      ),
    ).rejects.toMatchObject({ reason: "unavailable" });
    await expect(client.recall({ text: "morning" })).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(spy.total()).toBe(0);
  });

  it("rejects an authorizer that broadens the bound scope", async () => {
    const { spy, registry, clock } = setup();
    const identity = identityFor(actors.dispatch, subjects.customer42);
    const broadenedAuthorizer = {
      authorize: () => ({
        operation: "recall" as const,
        scope: scopeWith({ environment: "production" }),
        actor: identity.actor,
        subject: identity.subject,
        categories: [
          {
            categoryId: "appointment-preferences",
            version: 1,
            sourceVisible: true,
          },
        ],
      }),
    };
    const client = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer: broadenedAuthorizer,
      identity,
    });
    const error = await client.recall({ text: "morning" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(MemoryAuthorizationError);
    expect((error as MemoryAuthorizationError).reason).toBe("invalid_scope");
    expect(spy.total()).toBe(0);
  });

  it("prevents a read-only support reader from mutating or inspecting sources", async () => {
    const { spy, registry, clock, authorizer, dispatch } = setup();
    const created = await dispatch.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-1"),
      "op-seed",
    );
    const sourceRecord = await dispatch.inspect(created.id);
    expect(sourceRecord.source).toEqual(fixtureSource("evt-1"));
    const before = spy.total();
    authorizer.addRule({
      actor: actors.support,
      subject: subjects.customer42,
      categoryId: "appointment-preferences",
      version: 1,
      operations: ["recall", "list", "inspect"],
      sourceVisible: false,
    });
    const support = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.support, subjects.customer42),
    });
    const visible = await support.inspect(created.id);
    expect(visible.value).toEqual(slotValue("friday", "morning"));
    expect("source" in visible).toBe(false);
    const recalled = await support.recall({ text: "morning" });
    expect(recalled.items).toHaveLength(1);
    expect("source" in (recalled.items[0] ?? {})).toBe(false);
    const listed = await support.list();
    expect(listed.records).toHaveLength(1);
    expect("source" in (listed.records[0] ?? {})).toBe(false);

    const callsBeforeMutations = spy.total();
    const remembersBefore = spy.count("remember");
    await expect(
      support.remember(
        preferredSlotTarget,
        slotValue("thursday", "morning"),
        fixtureSource("evt-2"),
        "op-write",
      ),
    ).rejects.toBeInstanceOf(MemoryAuthorizationError);
    await expect(
      support.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("thursday", "morning"),
        fixtureSource("evt-2"),
        "op-correct",
      ),
    ).rejects.toBeInstanceOf(MemoryAuthorizationError);
    await expect(
      support.forget(created.id, { generation: 1, revision: 1 }, "op-forget"),
    ).rejects.toBeInstanceOf(MemoryNotFoundError);
    expect(spy.total()).toBe(callsBeforeMutations);
    expect(spy.count("remember")).toBe(remembersBefore);
    const current = await dispatch.inspect(created.id);
    expect(current.value).toEqual(slotValue("friday", "morning"));
  });

  it("normalizes invisible records as not found and blocks filter broadening", async () => {
    const { spy, registry, clock, authorizer, dispatch } = setup();
    const created = await dispatch.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-1"),
      "op-seed",
    );
    await dispatch.remember(
      preferredLanguageTarget,
      { language: "English" },
      fixtureSource("evt-2"),
      "op-lang",
    );
    // Support can read only appointment preferences.
    authorizer.addRule({
      actor: actors.support,
      subject: subjects.customer42,
      categoryId: "appointment-preferences",
      version: 1,
      operations: ["recall", "list", "inspect"],
    });
    const support = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.support, subjects.customer42),
    });
    const narrowed = await support.recall({
      categories: ["communication-preferences"],
      text: "English",
    });
    expect(narrowed.items).toEqual([]);
    const explicitOther = await support.recall({
      keys: [{ categoryId: "communication-preferences", key: "preferred-language" }],
    });
    expect(explicitOther.items).toEqual([]);
    expect((await support.list()).records).toHaveLength(1);
    expect((await support.inspect(created.id)).id).toBe(created.id);

    // Filters cannot supply an unauthorized scope field.
    await expect(
      support.recall({ text: "morning", tenantId: "south" } as never),
    ).rejects.toBeInstanceOf(MemoryValidationError);

    // Revocation blocks the next operation using the same bound client.
    authorizer.removeRules((rule) => rule.actor.id === "employee-8");
    expect((await support.recall({ text: "morning" })).items).toEqual([]);
    expect((await support.list()).records).toEqual([]);
    await expect(support.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
  });

  it("isolates tenants, environments, subjects and delegated actors", async () => {
    const { spy, registry, clock, authorizer, dispatch } = setup();
    const created = await dispatch.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-1"),
      "op-seed",
    );
    const otherScope = scopeWith({ environment: "production" });
    const productionAuthorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const production = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer: productionAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42, { scope: otherScope }),
    });
    expect((await production.recall({ text: "morning" })).items).toEqual([]);
    await expect(production.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
    await expect(production.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "evening"),
      fixtureSource("evt-2"),
      "op-forged",
    )).rejects.toBeInstanceOf(MemoryNotFoundError);

    const otherSubject = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.unrelated, subjects.customer43),
    });
    expect((await otherSubject.recall({ text: "morning" })).items).toEqual([]);
    await expect(otherSubject.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);

    const child = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer: new TestAuthorizer({ rules: [] }),
      identity: identityFor(actors.delegatedChild, subjects.customer42),
    });
    // Authorizer has no grant for a delegated child in this fixture.
    expect((await child.recall({ text: "morning" })).items).toEqual([]);
    await expect(child.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);
  });

  it("fails with a typed store error when no usable store is supplied and wraps raw store failures", async () => {
    const { registry, clock, authorizer } = setup();
    expect(() =>
      createMemoryClient({
        store: undefined as never,
        clock,
        categories: registry,
        authorizer,
        identity: identityFor(actors.dispatch, subjects.customer42),
      }),
    ).toThrow(MemoryStoreUnavailableError);
    const failingStore = {
      remember: async () => {
        throw new Error("driver exploded with secret sql");
      },
      correct: async () => ({}),
      forget: async () => ({}),
      inspect: async () => undefined,
      list: async () => ({ records: [], truncated: false }),
      queryCandidates: async () => ({ records: [], truncated: false }),
      deletionStatus: async () => undefined,
    };
    const client = createMemoryClient({
      store: failingStore as never,
      clock,
      categories: registry,
      authorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    const error = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(MemoryStoreUnavailableError);
    expect((error as Error).message).not.toContain("secret sql");
  });

  it("reauthorizes on every call and accepts only matching operation scopes", async () => {
    const { spy, registry, clock, authorizer, dispatch } = setup();
    let authorizations = 0;
    const wrapped = {
      authorize: (request: Parameters<typeof authorizer.authorize>[0]) => {
        authorizations += 1;
        return authorizer.authorize(request);
      },
    };
    const client = createMemoryClient({
      store: spy.store,
      clock,
      categories: registry,
      authorizer: wrapped,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    const created = await client.remember(
      preferredSlotTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-1"),
      "op-1",
    );
    await client.recall({ text: "morning" });
    await client.inspect(created.id);
    expect(authorizations).toBe(3);
    expect((await dispatch.list()).records).toHaveLength(1);
  });
});
