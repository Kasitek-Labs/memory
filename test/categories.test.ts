import { describe, expect, it } from "vitest";
import {
  MemoryCategoryRegistry,
  MemoryValidationError,
  createCategoryRegistry,
} from "../src/index.js";

const slotSchema = {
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

const slotSchemaV2 = {
  id: "slot-v2",
  type: "object",
  fields: {
    weekday: {
      type: "enum",
      values: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
    },
    period: { type: "enum", values: ["morning", "afternoon", "evening"] },
    timeZone: { type: "timeZone" },
    preferredStaff: { type: "string", maxLength: 64 },
  },
};

const categoryV1 = {
  id: "appointment-preferences",
  version: 1,
  subjects: ["customer"],
  mode: "explicit",
  keys: {
    "preferred-slot": { schema: "slot-v1", cardinality: "single" },
  },
  retentionDays: 90,
  recall: { maxEntries: 2, maxTokens: 120 },
};

function registryWithFixture(): MemoryCategoryRegistry {
  const registry = createCategoryRegistry();
  registry.registerSchema(slotSchema);
  registry.registerSchema(slotSchemaV2);
  registry.registerCategory(categoryV1);
  return registry;
}

describe("MEM-05 versioned memory categories", () => {
  it("validates an explicit slot with weekday, period and time zone", () => {
    const registry = registryWithFixture();
    const category = registry.resolve("appointment-preferences", 1);
    expect(category).toBeDefined();
    registry.validateValue(category!, "preferred-slot", {
      weekday: "thursday",
      period: "morning",
      timeZone: "Africa/Johannesburg",
    });
    expect(registry.searchableFields(category!, "preferred-slot")).toEqual([
      "weekday",
      "period",
      "timeZone",
    ]);
  });

  it("rejects unknown fields, invalid enums, invalid zones and wrong subject types", () => {
    const registry = registryWithFixture();
    const category = registry.resolve("appointment-preferences", 1)!;
    expect(() =>
      registry.validateValue(category, "preferred-slot", {
        weekday: "thursday",
        period: "morning",
        timeZone: "Africa/Johannesburg",
        note: "transcript",
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.validateValue(category, "preferred-slot", {
        weekday: "funday",
        period: "morning",
        timeZone: "Africa/Johannesburg",
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.validateValue(category, "preferred-slot", {
        weekday: "thursday",
        period: "morning",
        timeZone: "Mars/Olympus",
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.validateValue(category, "preferred-slot", {
        weekday: "thursday",
        period: "morning",
      }),
    ).toThrow(MemoryValidationError);
    expect(() => registry.assertSubjectAllowed(category, "team")).toThrow(
      MemoryValidationError,
    );
    expect(() => registry.validateValue(category, "missing-key", {})).toThrow(
      MemoryValidationError,
    );
  });

  it("rejects negative budgets, shortened invalid TTLs, unknown schemas and duplicate versions", () => {
    const registry = registryWithFixture();
    expect(() =>
      registry.registerCategory({
        ...categoryV1,
        id: "negative-budget",
        recall: { maxEntries: -1, maxTokens: 10 },
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.registerCategory({
        ...categoryV1,
        id: "negative-tokens",
        recall: { maxEntries: 1, maxTokens: -1 },
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.registerCategory({
        ...categoryV1,
        id: "zero-ttl",
        retentionDays: 0,
      }),
    ).toThrow(MemoryValidationError);
    expect(() =>
      registry.registerCategory({
        ...categoryV1,
        id: "unknown-schema",
        keys: { "preferred-slot": { schema: "missing", cardinality: "single" } },
      }),
    ).toThrow(MemoryValidationError);
    expect(() => registry.registerCategory(categoryV1)).toThrow(MemoryValidationError);
    expect(() =>
      registry.registerCategory({ ...categoryV1, id: "extraction-category", mode: "inferred" }),
    ).toThrow(MemoryValidationError);
  });

  it("keeps incompatible schema versions immutable and independently resolvable", () => {
    const registry = registryWithFixture();
    const v2 = registry.registerCategory({
      ...categoryV1,
      version: 2,
      keys: {
        "preferred-slot": {
          schema: "slot-v2",
          cardinality: "single",
          retentionDays: 30,
          searchableFields: ["weekday", "period"],
        },
      },
    });
    expect(v2.version).toBe(2);
    expect(registry.resolve("appointment-preferences")?.version).toBe(2);
    const v1 = registry.resolve("appointment-preferences", 1)!;
    expect(v1.keys["preferred-slot"]?.schema).toBe("slot-v1");
    expect(Object.isFrozen(v1)).toBe(true);
    expect(Object.isFrozen(v1.keys)).toBe(true);
    expect(() =>
      registry.validateValue(v1, "preferred-slot", {
        weekday: "friday",
        period: "morning",
        timeZone: "UTC",
        preferredStaff: "employee-9",
      }),
    ).toThrow(MemoryValidationError);
    registry.validateValue(v2, "preferred-slot", {
      weekday: "friday",
      period: "morning",
      timeZone: "UTC",
      preferredStaff: "employee-9",
    });
    expect(registry.searchableFields(v2, "preferred-slot")).toEqual(["weekday", "period"]);
  });

  it("rejects unknown category versions and malformed schemas", () => {
    const registry = registryWithFixture();
    expect(registry.resolve("appointment-preferences", 99)).toBeUndefined();
    expect(registry.resolve("unknown-category")).toBeUndefined();
    expect(() => registry.resolve("appointment-preferences", 0)).toThrow(
      MemoryValidationError,
    );
    expect(() => registry.registerSchema({ ...slotSchema, id: "slot-v1" })).toThrow(
      MemoryValidationError,
    );
    expect(() =>
      registry.registerSchema({
        id: "bad-enum",
        type: "object",
        fields: { value: { type: "enum", values: [] } },
      }),
    ).toThrow(MemoryValidationError);
  });
});
