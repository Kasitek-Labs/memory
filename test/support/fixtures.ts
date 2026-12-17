import type {
  MemoryTarget,
  Scope,
  SourceRef,
  SubjectRef,
  VerifiedMemoryIdentity,
  MemoryOperation,
} from "../../src/index.js";
import { createCategoryRegistry, MemoryCategoryRegistry } from "../../src/index.js";
import type { TestRule } from "./authorizer.js";

export const fixtureScope: Scope = {
  tenantId: "north",
  projectId: "operations",
  environment: "test",
  namespace: "field",
};

export function scopeWith(overrides: Partial<Scope>): Scope {
  return { ...fixtureScope, ...overrides };
}

export const actors = {
  dispatch: { kind: "user" as const, id: "employee-7" },
  support: { kind: "user" as const, id: "employee-8" },
  unrelated: { kind: "user" as const, id: "employee-99" },
  delegatedChild: {
    kind: "delegated" as const,
    id: "child-agent",
    onBehalfOf: "employee-7",
  },
  service: { kind: "service" as const, id: "svc-sync" },
};

export const subjects = {
  customer42: { type: "customer", id: "c42" },
  customer43: { type: "customer", id: "c43" },
  teamField: { type: "team", id: "field" },
};

export const slotSchema = {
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
};

export const languageSchema = {
  id: "language-v1",
  type: "object",
  fields: {
    language: { type: "string", minLength: 1, maxLength: 64 },
  },
};

export const teamConventionsCategory = {
  id: "team-conventions",
  version: 1,
  subjects: ["team"],
  mode: "explicit",
  keys: {
    "handover-window": { schema: "slot-v1", cardinality: "single" },
  },
  retentionDays: 30,
  recall: { maxEntries: 2, maxTokens: 120 },
};

export function createFixtureRegistry(): MemoryCategoryRegistry {
  const registry = createCategoryRegistry();
  registry.registerSchema(slotSchema);
  registry.registerSchema(languageSchema);
  registry.registerCategory({
    id: "appointment-preferences",
    version: 1,
    subjects: ["customer"],
    mode: "explicit",
    keys: {
      "preferred-slot": { schema: "slot-v1", cardinality: "single" },
    },
    retentionDays: 90,
    recall: { maxEntries: 2, maxTokens: 120 },
  });
  registry.registerCategory({
    id: "communication-preferences",
    version: 1,
    subjects: ["customer"],
    mode: "explicit",
    keys: {
      "preferred-language": { schema: "language-v1", cardinality: "single" },
    },
    retentionDays: 90,
    recall: { maxEntries: 2, maxTokens: 120 },
  });
  registry.registerCategory(teamConventionsCategory);
  return registry;
}

export function identityFor(
  actor: VerifiedMemoryIdentity["actor"],
  subject: SubjectRef = subjects.customer42,
  options: { scope?: Scope; agentId?: string } = {},
): VerifiedMemoryIdentity {
  return {
    scope: options.scope ?? fixtureScope,
    actor,
    subject,
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
  };
}

export function fixtureSource(id: string, occurredAt?: string): SourceRef {
  return {
    type: "conversation-event",
    id,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  };
}

export function slotValue(
  weekday: "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday",
  period: "morning" | "afternoon" | "evening",
  timeZone = "Africa/Johannesburg",
): { weekday: string; period: string; timeZone: string } {
  return { weekday, period, timeZone };
}

export const preferredSlotTarget: MemoryTarget = {
  category: "appointment-preferences",
  key: "preferred-slot",
};

export const preferredLanguageTarget: MemoryTarget = {
  category: "communication-preferences",
  key: "preferred-language",
};

export const handoverWindowTarget: MemoryTarget = {
  category: "team-conventions",
  key: "handover-window",
};

export function allOperations(): readonly MemoryOperation[] {
  return [
    "remember",
    "correct",
    "forget",
    "recall",
    "inspect",
    "list",
    "inspect-deletion",
  ];
}

export function customerAppointmentRules(
  actor: VerifiedMemoryIdentity["actor"],
  operations: readonly MemoryOperation[] = allOperations(),
  subject: SubjectRef = subjects.customer42,
): TestRule[] {
  return [
    {
      actor,
      subject,
      categoryId: "appointment-preferences",
      version: 1,
      operations,
      sourceVisible: true,
    },
    {
      actor,
      subject,
      categoryId: "communication-preferences",
      version: 1,
      operations,
      sourceVisible: true,
    },
  ];
}
