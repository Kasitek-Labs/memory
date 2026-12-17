import { MemoryConflictError } from "../contracts/errors.js";
import type { MemoryRecord, MemoryVersion, SourceRef } from "../contracts/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RecordVersionState {
  readonly status: "active" | "forgotten" | "expired";
  readonly generation: number;
  readonly revision: number;
}

export function nextCreateVersion(state?: RecordVersionState): MemoryVersion {
  if (!state) return { generation: 1, revision: 1 };
  return { generation: state.generation + 1, revision: state.revision + 1 };
}

export function assertExpectedVersion(
  current: MemoryVersion,
  expected: MemoryVersion,
): void {
  if (
    expected.generation !== current.generation ||
    expected.revision !== current.revision
  ) {
    throw new MemoryConflictError("stale_version");
  }
}

export function nextCorrectionVersion(
  state: RecordVersionState,
  expected: MemoryVersion,
): MemoryVersion {
  if (state.status !== "active") throw new MemoryConflictError("stale_version");
  assertExpectedVersion(state, expected);
  return { generation: state.generation, revision: state.revision + 1 };
}

export function assertForgetVersion(
  state: RecordVersionState,
  expected: MemoryVersion,
): MemoryVersion {
  if (state.status !== "active") throw new MemoryConflictError("stale_version");
  assertExpectedVersion(state, expected);
  return { generation: state.generation, revision: state.revision };
}

export function assertSourceNotBackdated(
  current: SourceRef,
  candidate: SourceRef,
): void {
  if (current.occurredAt === undefined || candidate.occurredAt === undefined) return;
  if (Date.parse(candidate.occurredAt) < Date.parse(current.occurredAt)) {
    throw new MemoryConflictError("backdated_source");
  }
}

export function isRecordExpiredAt(
  record: Pick<MemoryRecord, "expiresAt" | "validTo" | "recordedAt">,
  nowMs: number,
  retentionDays?: number,
): boolean {
  if (nowMs >= Date.parse(record.expiresAt)) return true;
  if (record.validTo !== undefined && nowMs >= Date.parse(record.validTo)) return true;
  if (retentionDays !== undefined) {
    const capMs = Date.parse(record.recordedAt) + retentionDays * DAY_MS;
    if (nowMs >= capMs) return true;
  }
  return false;
}

/** Half-open validity interval and expiry: at the expiry instant it is ineligible. */
export function isRecordRecallableAt(
  record: Pick<MemoryRecord, "expiresAt" | "validFrom" | "validTo" | "recordedAt">,
  nowMs: number,
  retentionDays?: number,
): boolean {
  if (nowMs < Date.parse(record.validFrom)) return false;
  return !isRecordExpiredAt(record, nowMs, retentionDays);
}
