import { describe, expect, it } from "vitest";
import {
  MemoryAuthorizationError,
  MemoryNotFoundError,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "../src/index.js";
import {
  FakeClock,
  TeamMembershipAuthorizer,
  TestAuthorizer,
  actors,
  createFixtureRegistry,
  customerAppointmentRules,
  fixtureSource,
  handoverWindowTarget,
  identityFor,
  preferredSlotTarget,
  slotValue,
  subjects,
  teamConventionsCategory,
} from "./support/index.js";

describe("MEM-06 intentional sharing across two agents", () => {
  function setup() {
    const clock = new FakeClock();
    const registry = createFixtureRegistry();
    const store = createInMemoryMemoryStore();
    const teamAuthorizer = new TeamMembershipAuthorizer({
      categoryId: teamConventionsCategory.id,
      version: teamConventionsCategory.version,
      categorySubject: subjects.teamField,
    });
    teamAuthorizer.grant(actors.dispatch.id, "write");
    teamAuthorizer.grant(actors.support.id, "read");
    const dispatch = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: teamAuthorizer,
      identity: identityFor(actors.dispatch, subjects.teamField),
    });
    const support = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: teamAuthorizer,
      identity: identityFor(actors.support, subjects.teamField),
    });
    return { clock, registry, store, teamAuthorizer, dispatch, support };
  }

  it("lets dispatch update a shared value that support can only read", async () => {
    const { dispatch, support } = setup();
    const created = await dispatch.remember(
      handoverWindowTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-team-1"),
      "op-team-1",
    );
    const read = await support.inspect(created.id);
    expect(read.value).toEqual(slotValue("thursday", "morning"));
    const recalled = await support.recall({ text: "morning" });
    expect(recalled.items).toHaveLength(1);
    expect(recalled.items[0]?.key).toBe("handover-window");

    await expect(
      support.remember(
        handoverWindowTarget,
        slotValue("friday", "morning"),
        fixtureSource("evt-team-2"),
        "op-support-write",
      ),
    ).rejects.toBeInstanceOf(MemoryAuthorizationError);
    await expect(
      support.correct(
        created.id,
        { generation: 1, revision: 1 },
        slotValue("friday", "morning"),
        fixtureSource("evt-team-2"),
        "op-support-correct",
      ),
    ).rejects.toBeInstanceOf(MemoryAuthorizationError);
    await expect(
      support.forget(created.id, { generation: 1, revision: 1 }, "op-support-forget"),
    ).rejects.toBeInstanceOf(MemoryNotFoundError);

    const corrected = await dispatch.correct(
      created.id,
      { generation: 1, revision: 1 },
      slotValue("friday", "morning"),
      fixtureSource("evt-team-3"),
      "op-team-correct",
    );
    expect(corrected.revision).toBe(2);
    expect((await support.inspect(created.id)).value).toEqual(
      slotValue("friday", "morning"),
    );
  });

  it("blocks the next read immediately when membership is revoked from the same session", async () => {
    const { dispatch, support, teamAuthorizer } = setup();
    const created = await dispatch.remember(
      handoverWindowTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-team-1"),
      "op-team-1",
    );
    expect((await support.list()).records).toHaveLength(1);
    expect((await support.inspect(created.id)).revision).toBe(1);

    teamAuthorizer.revoke(actors.support.id);
    expect((await support.list()).records).toEqual([]);
    expect((await support.recall({ text: "morning" })).items).toEqual([]);
    await expect(support.inspect(created.id)).rejects.toBeInstanceOf(MemoryNotFoundError);

    teamAuthorizer.grant(actors.support.id, "read");
    expect((await support.list()).records).toHaveLength(1);
  });

  it("gives unrelated employees and delegated children no access without a grant", async () => {
    const { dispatch, clock, registry, store, teamAuthorizer } = setup();
    await dispatch.remember(
      handoverWindowTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-team-1"),
      "op-team-1",
    );
    const unrelated = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: teamAuthorizer,
      identity: identityFor(actors.unrelated, subjects.teamField),
    });
    expect((await unrelated.list()).records).toEqual([]);
    expect((await unrelated.recall({ text: "morning" })).items).toEqual([]);

    const child = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: teamAuthorizer,
      identity: identityFor(actors.delegatedChild, subjects.teamField),
    });
    expect((await child.list()).records).toEqual([]);
    expect((await child.recall({ text: "morning" })).items).toEqual([]);
  });

  it("keeps shared team facts separate from personal customer preferences", async () => {
    const { clock, registry, store, dispatch, teamAuthorizer } = setup();
    const teamRecord = await dispatch.remember(
      handoverWindowTarget,
      slotValue("thursday", "morning"),
      fixtureSource("evt-team-1"),
      "op-team-1",
    );
    const customerAuthorizer = new TestAuthorizer({
      rules: customerAppointmentRules(actors.dispatch),
    });
    const customer = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: customerAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    const personalRecord = await customer.remember(
      preferredSlotTarget,
      slotValue("friday", "morning"),
      fixtureSource("evt-personal-1"),
      "op-personal-1",
    );
    expect(teamRecord.id).not.toBe(personalRecord.id);
    const shared = await dispatch.list();
    expect(shared.records.map((record) => record.subject.type)).toEqual(["team"]);
    const personal = await customer.list();
    expect(personal.records.map((record) => record.subject.type)).toEqual(["customer"]);
    // Team authorizer returns no category grants for a customer subject.
    const crossClient = createMemoryClient({
      store,
      clock,
      categories: registry,
      authorizer: teamAuthorizer,
      identity: identityFor(actors.dispatch, subjects.customer42),
    });
    expect((await crossClient.list()).records).toEqual([]);
  });
});
