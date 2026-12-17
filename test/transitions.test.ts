import { describe, expect, it } from "vitest";
import {
  MemoryConflictError,
  assertExpectedVersion,
  assertForgetVersion,
  assertSourceNotBackdated,
  isRecordExpiredAt,
  isRecordRecallableAt,
  nextCorrectionVersion,
  nextCreateVersion,
} from "../src/index.js";

const record = {
  recordedAt: "2026-12-13T09:00:00.000Z",
  validFrom: "2026-12-13T09:00:00.000Z",
  expiresAt: "2027-03-13T09:00:00.000Z",
};

describe("MEM-04 pure deterministic revision transitions", () => {
  it("allocates create and fresh-generation versions deterministically", () => {
    expect(nextCreateVersion()).toEqual({ generation: 1, revision: 1 });
    expect(
      nextCreateVersion({ status: "forgotten", generation: 1, revision: 2 }),
    ).toEqual({ generation: 2, revision: 3 });
    expect(
      nextCreateVersion({ status: "expired", generation: 2, revision: 2 }),
    ).toEqual({ generation: 3, revision: 3 });
  });

  it("requires matching expected generation and revision for correction and forget", () => {
    const state = { status: "active" as const, generation: 1, revision: 1 };
    expect(nextCorrectionVersion(state, { generation: 1, revision: 1 })).toEqual({
      generation: 1,
      revision: 2,
    });
    expect(assertForgetVersion(state, { generation: 1, revision: 1 })).toEqual({
      generation: 1,
      revision: 1,
    });
    expect(() => assertExpectedVersion(state, { generation: 1, revision: 2 })).toThrow(
      MemoryConflictError,
    );
    expect(() =>
      nextCorrectionVersion(
        { status: "forgotten", generation: 1, revision: 2 },
        { generation: 1, revision: 2 },
      ),
    ).toThrow(MemoryConflictError);
    expect(() =>
      assertForgetVersion(
        { status: "expired", generation: 1, revision: 2 },
        { generation: 1, revision: 2 },
      ),
    ).toThrow(MemoryConflictError);
  });

  it("rejects a backdated candidate without rejecting later or undated sources", () => {
    expect(() =>
      assertSourceNotBackdated(
        { type: "event", id: "new", occurredAt: "2026-12-13T10:00:00Z" },
        { type: "event", id: "old", occurredAt: "2026-12-13T08:00:00Z" },
      ),
    ).toThrow(MemoryConflictError);
    expect(() =>
      assertSourceNotBackdated(
        { type: "event", id: "new", occurredAt: "2026-12-13T10:00:00Z" },
        { type: "event", id: "same", occurredAt: "2026-12-13T10:00:00Z" },
      ),
    ).not.toThrow();
    expect(() =>
      assertSourceNotBackdated(
        { type: "event", id: "a" },
        { type: "event", id: "b", occurredAt: "2026-12-13T08:00:00Z" },
      ),
    ).not.toThrow();
  });

  it("treats validity and expiry as half-open intervals at exact boundaries", () => {
    const expiryMs = Date.parse(record.expiresAt);
    expect(isRecordExpiredAt(record, expiryMs - 1)).toBe(false);
    expect(isRecordExpiredAt(record, expiryMs)).toBe(true);
    expect(isRecordExpiredAt(record, expiryMs + 1)).toBe(true);
    expect(isRecordRecallableAt(record, Date.parse(record.validFrom) - 1)).toBe(false);
    expect(isRecordRecallableAt(record, Date.parse(record.validFrom))).toBe(true);
    expect(isRecordRecallableAt(record, expiryMs - 1)).toBe(true);
    expect(isRecordRecallableAt(record, expiryMs)).toBe(false);
    const recordedMs = Date.parse(record.recordedAt);
    const cap = 3 * 24 * 60 * 60 * 1000;
    expect(isRecordRecallableAt(record, recordedMs + cap - 1, 3)).toBe(true);
    expect(isRecordRecallableAt(record, recordedMs + cap, 3)).toBe(false);
  });
});
