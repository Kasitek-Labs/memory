import { describe, expect, it } from "vitest";
import {
  MemoryValidationError,
  canonicalJson,
  deriveRecordId,
  validateActorRef,
  validateMemoryRecord,
  validateScope,
  validateSourceRef,
  validateSubjectRef,
  validateVerifiedIdentity,
  validateVersion,
} from "../src/index.js";

describe("MEM-03 actor, subject and versioned records", () => {
  const scope = {
    tenantId: "north",
    projectId: "operations",
    environment: "test",
    namespace: "field",
  };
  const actor = { kind: "user" as const, id: "employee-7" };
  const subject = { type: "customer", id: "c42" };

  it("round-trips the synthetic identity fixture through JSON", () => {
    const identity = validateVerifiedIdentity({
      scope,
      actor,
      subject,
      agentId: "dispatch",
    });
    const parsed = validateVerifiedIdentity(JSON.parse(JSON.stringify(identity)));
    expect(parsed).toEqual(identity);
    expect(parsed.scope).not.toBe(identity.scope);
  });

  it("distinguishes service, user and delegated actors and validates delegation", () => {
    expect(validateActorRef({ kind: "service", id: "svc-1" }).kind).toBe("service");
    expect(validateActorRef({ kind: "user", id: "employee-7" }).kind).toBe("user");
    expect(
      validateActorRef({ kind: "delegated", id: "child-agent", onBehalfOf: "employee-7" })
        .onBehalfOf,
    ).toBe("employee-7");
    expect(() => validateActorRef({ kind: "delegated", id: "child-agent" })).toThrow(
      MemoryValidationError,
    );
    expect(() =>
      validateActorRef({ kind: "user", id: "employee-7", onBehalfOf: "boss" }),
    ).toThrow(MemoryValidationError);
    expect(() => validateActorRef({ kind: "robot", id: "r2" })).toThrow(MemoryValidationError);
  });

  it("rejects invalid or missing scopes, blank subjects and invalid timestamps", () => {
    expect(() => validateScope({ ...scope, tenantId: "" })).toThrow(MemoryValidationError);
    expect(() => validateScope({ ...scope, environment: "  " })).toThrow(MemoryValidationError);
    expect(() => validateScope({ ...scope, extra: "field" })).toThrow(MemoryValidationError);
    expect(() => validateSubjectRef({ type: "customer", id: "" })).toThrow(
      MemoryValidationError,
    );
    expect(() => validateSubjectRef({ id: "c42" })).toThrow(MemoryValidationError);
    expect(() => validateSourceRef({ type: "event", id: "evt-1", occurredAt: "yesterday" })).toThrow(
      MemoryValidationError,
    );
    expect(() =>
      validateSourceRef({
        type: "event",
        id: "evt-1",
        occurredAt: "2026-12-13T09:00:00Z",
        transcript: "private words",
      } as never),
    ).toThrow(MemoryValidationError);
  });

  it("preserves business validity separately from observation time", () => {
    const version = validateVersion({ generation: 1, revision: 1 });
    expect(version).toEqual({ generation: 1, revision: 1 });
    expect(() => validateVersion({ generation: 0, revision: 1 })).toThrow(MemoryValidationError);
    expect(() => validateVersion({ generation: 1, revision: -1 })).toThrow(MemoryValidationError);
    const record = validateMemoryRecord({
      id: "mem_fixture",
      scope,
      subject,
      category: "appointment-preferences",
      categoryVersion: 1,
      key: "preferred-slot",
      generation: 1,
      revision: 2,
      value: { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" },
      source: { type: "conversation-event", id: "evt-2", occurredAt: "2026-12-13T08:55:00Z" },
      actor,
      recordedAt: "2026-12-13T09:00:00Z",
      validFrom: "2026-12-13T09:00:00Z",
      expiresAt: "2027-03-13T09:00:00Z",
    });
    expect(record.source.occurredAt).toBe("2026-12-13T08:55:00Z");
    expect(record.recordedAt).not.toBe(record.source.occurredAt);
  });

  it("canonicalizes tuple inputs without concatenation ambiguity", () => {
    expect(canonicalJson(["a", "b:c"])).not.toBe(canonicalJson(["a:b", "c"]));
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(MemoryValidationError);
  });

  it("derives stable record identities from tuples with delimiters and environment separation", () => {
    const category = "appointment-preferences";
    const key = "preferred-slot";
    const first = deriveRecordId(
      { ...scope, tenantId: "a:b", projectId: "c" },
      subject,
      category,
      key,
    );
    const second = deriveRecordId(
      { ...scope, tenantId: "a", projectId: "b:c" },
      subject,
      category,
      key,
    );
    expect(first).not.toBe(second);
    expect(first).toBe(
      deriveRecordId({ ...scope, tenantId: "a:b", projectId: "c" }, subject, category, key),
    );
    const testEnv = deriveRecordId(scope, { type: "customer", id: "c:42" }, category, key);
    const prodEnv = deriveRecordId(
      { ...scope, environment: "production" },
      { type: "customer", id: "c:42" },
      category,
      key,
    );
    expect(testEnv).not.toBe(prodEnv);
    expect(testEnv).toBe(
      deriveRecordId(scope, { type: "customer", id: "c:42" }, category, key),
    );
  });
});
