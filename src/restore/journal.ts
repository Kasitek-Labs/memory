import type { Scope, SubjectRef } from "../contracts/types.js";
import { MemoryValidationError } from "../contracts/errors.js";
import { isPlainRecord } from "../validation/canonical.js";
import {
  validateIsoInstant,
  validateScope,
  validateSubjectRef,
} from "../validation/validate.js";

export interface ErasureMarker {
  readonly eventId: number;
  readonly storeId: string;
  readonly scope: Scope;
  readonly subject: SubjectRef;
  readonly recordId: string;
  readonly generation: number;
  readonly deletedAt: string;
}

export interface ErasureJournal {
  readonly sinceEventId: number;
  readonly checkpoint: number;
  readonly markers: readonly ErasureMarker[];
}

export interface ErasureJournalExportOptions {
  readonly sinceEventId?: number;
}

export interface RestoreVerification {
  readonly verified: boolean;
  readonly checkpoint: number;
  readonly markerCount: number;
  readonly appliedMarkers: number;
  readonly remainingValues: number;
  /** Optional vector-index leftovers reported by retrieval index adapters. */
  readonly remainingVectors?: number;
  readonly problems: readonly string[];
}

export interface ErasureJournalStore {
  exportErasures(options?: ErasureJournalExportOptions): Promise<ErasureJournal>;
  applyErasureJournal(
    journal: ErasureJournal,
  ): Promise<{ readonly applied: number; readonly checkpoint: number }>;
  verifyRestore(journal: ErasureJournal): Promise<RestoreVerification>;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function validateErasureJournal(journal: unknown, options: { fullRestore?: boolean } = {}): string[] {
  const problems: string[] = [];
  if (!isPlainRecord(journal)) return ["journal: must be an object"];
  for (const key of Object.keys(journal)) {
    if (!["sinceEventId", "checkpoint", "markers"].includes(key)) {
      problems.push(`journal.${key}: unknown field`);
    }
  }
  const since = journal.sinceEventId;
  const checkpoint = journal.checkpoint;
  if (!isNonNegativeInteger(since)) problems.push("journal.sinceEventId: must be a non-negative integer");
  if (!isNonNegativeInteger(checkpoint)) problems.push("journal.checkpoint: must be a non-negative integer");
  if (isNonNegativeInteger(since) && isNonNegativeInteger(checkpoint) && checkpoint < since) {
    problems.push("journal.checkpoint: cannot precede sinceEventId");
  }
  if (options.fullRestore && since !== 0) {
    problems.push("journal.sinceEventId: full restore verification requires a journal from event 0");
  }
  if (!Array.isArray(journal.markers)) {
    problems.push("journal.markers: must be an array");
    return problems;
  }
  if (!isNonNegativeInteger(since) || !isNonNegativeInteger(checkpoint)) return problems;
  let expected = since + 1;
  for (let index = 0; index < journal.markers.length; index += 1) {
    const raw = journal.markers[index];
    const label = `journal.markers[${index}]`;
    if (!isPlainRecord(raw)) {
      problems.push(`${label}: must be an object`);
      continue;
    }
    for (const key of Object.keys(raw)) {
      if (!["eventId", "storeId", "scope", "subject", "recordId", "generation", "deletedAt"].includes(key)) {
        problems.push(`${label}.${key}: unknown field`);
      }
    }
    if (
      typeof raw.eventId !== "number" ||
      !Number.isSafeInteger(raw.eventId) ||
      raw.eventId < 1
    ) {
      problems.push(`${label}.eventId: must be a positive integer`);
    } else if (raw.eventId < expected) {
      problems.push(`${label}.eventId: duplicate or out-of-order event ${raw.eventId}`);
    } else if (raw.eventId > expected) {
      problems.push(`missing journal interval: expected event ${expected}, found ${raw.eventId}`);
    }
    if (typeof raw.eventId === "number" && Number.isSafeInteger(raw.eventId)) {
      expected = Math.max(expected, raw.eventId + 1);
    }
    if (typeof raw.storeId !== "string" || raw.storeId.trim().length === 0) {
      problems.push(`${label}.storeId: must be a non-blank string`);
    }
    if (typeof raw.recordId !== "string" || raw.recordId.trim().length === 0) {
      problems.push(`${label}.recordId: must be a non-blank string`);
    }
    if (
      typeof raw.generation !== "number" ||
      !Number.isSafeInteger(raw.generation) ||
      raw.generation < 1
    ) {
      problems.push(`${label}.generation: must be a positive integer`);
    }
    try {
      validateScope(raw.scope);
      validateSubjectRef(raw.subject);
      validateIsoInstant(raw.deletedAt, `${label}.deletedAt`);
    } catch (error) {
      if (error instanceof MemoryValidationError) problems.push(...error.issues);
      else problems.push(`${label}: invalid marker fields`);
    }
  }
  if (isNonNegativeInteger(checkpoint) && expected - 1 < checkpoint) {
    problems.push(
      `missing journal interval: expected events through checkpoint ${checkpoint}, found through ${expected - 1}`,
    );
  }
  return problems;
}

export function assertValidErasureJournal(
  journal: ErasureJournal,
  options: { fullRestore?: boolean } = {},
): void {
  const problems = validateErasureJournal(journal, options);
  if (problems.length > 0) {
    throw new MemoryValidationError("Invalid erasure journal", problems);
  }
}
