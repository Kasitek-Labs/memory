import { MemoryValidationError } from "../contracts/errors.js";
import type {
  ActorRef,
  MemoryRecord,
  MemoryVersion,
  Scope,
  SourceRef,
  SubjectRef,
  VerifiedMemoryIdentity,
} from "../contracts/types.js";
import { isPlainRecord, jsonClone } from "./canonical.js";

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function nonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  issues: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(`${label}.${key}: unknown field`);
  }
}

export function validateIsoInstant(value: unknown, label: string): string {
  if (typeof value !== "string" || !ISO_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new MemoryValidationError("Invalid value", [`${label}: must be a UTC ISO-8601 instant`]);
  }
  return value;
}

export function validateScope(value: unknown): Scope {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid scope", ["scope: must be an object"]);
  }
  assertKnownKeys(value, ["tenantId", "projectId", "environment", "namespace"], "scope", issues);
  for (const key of ["tenantId", "projectId", "environment", "namespace"] as const) {
    if (!nonBlankString(value[key])) issues.push(`scope.${key}: must be a non-blank string`);
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid scope", issues);
  return {
    tenantId: value.tenantId as string,
    projectId: value.projectId as string,
    environment: value.environment as string,
    namespace: value.namespace as string,
  };
}

export function validateActorRef(value: unknown): ActorRef {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid actor", ["actor: must be an object"]);
  }
  assertKnownKeys(value, ["kind", "id", "onBehalfOf"], "actor", issues);
  if (!["service", "user", "delegated"].includes(String(value.kind))) {
    issues.push("actor.kind: must be service, user or delegated");
  }
  if (!nonBlankString(value.id)) issues.push("actor.id: must be a non-blank string");
  if (value.kind === "delegated") {
    if (!nonBlankString(value.onBehalfOf)) {
      issues.push("actor.onBehalfOf: required for delegated actor");
    }
  } else if (value.onBehalfOf !== undefined) {
    issues.push("actor.onBehalfOf: only allowed for delegated actor");
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid actor", issues);
  const actor: ActorRef = {
    kind: value.kind as ActorRef["kind"],
    id: value.id as string,
  };
  return value.onBehalfOf !== undefined
    ? { ...actor, onBehalfOf: value.onBehalfOf as string }
    : actor;
}

export function validateSubjectRef(value: unknown): SubjectRef {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid subject", ["subject: must be an object"]);
  }
  assertKnownKeys(value, ["type", "id"], "subject", issues);
  if (!nonBlankString(value.type)) issues.push("subject.type: must be a non-blank string");
  if (!nonBlankString(value.id)) issues.push("subject.id: must be a non-blank string");
  if (issues.length > 0) throw new MemoryValidationError("Invalid subject", issues);
  return { type: value.type as string, id: value.id as string };
}

export function validateSourceRef(value: unknown): SourceRef {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid source reference", ["source: must be an object"]);
  }
  assertKnownKeys(value, ["type", "id", "occurredAt"], "source", issues);
  if (!nonBlankString(value.type)) issues.push("source.type: must be a non-blank string");
  if (!nonBlankString(value.id)) issues.push("source.id: must be a non-blank string");
  if (value.occurredAt !== undefined) {
    try {
      validateIsoInstant(value.occurredAt, "source.occurredAt");
    } catch (error) {
      if (error instanceof MemoryValidationError) issues.push(...error.issues);
      else issues.push("source.occurredAt: invalid timestamp");
    }
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid source reference", issues);
  return value.occurredAt !== undefined
    ? { type: value.type as string, id: value.id as string, occurredAt: value.occurredAt as string }
    : { type: value.type as string, id: value.id as string };
}

export function validateVersion(value: unknown, label = "version"): MemoryVersion {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid version", [`${label}: must be an object`]);
  }
  assertKnownKeys(value, ["generation", "revision"], label, issues);
  for (const key of ["generation", "revision"] as const) {
    const field = value[key];
    if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 1) {
      issues.push(`${label}.${key}: must be a positive integer`);
    }
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid version", issues);
  return { generation: value.generation as number, revision: value.revision as number };
}

export function validateVerifiedIdentity(value: unknown): VerifiedMemoryIdentity {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid verified identity", ["identity: must be an object"]);
  }
  assertKnownKeys(value, ["scope", "actor", "subject", "agentId"], "identity", issues);
  if (issues.length > 0) throw new MemoryValidationError("Invalid verified identity", issues);
  const scope = validateScope(value.scope);
  const actor = validateActorRef(value.actor);
  const subject = validateSubjectRef(value.subject);
  if (value.agentId !== undefined && !nonBlankString(value.agentId)) {
    throw new MemoryValidationError("Invalid verified identity", [
      "identity.agentId: must be a non-blank string",
    ]);
  }
  return value.agentId !== undefined
    ? { scope, actor, subject, agentId: value.agentId as string }
    : { scope, actor, subject };
}

export function validateOperationId(value: unknown): string {
  if (!nonBlankString(value)) {
    throw new MemoryValidationError("Invalid operation", [
      "operationId: must be a non-blank string",
    ]);
  }
  return value;
}

export function validateRecordId(value: unknown): string {
  if (!nonBlankString(value)) {
    throw new MemoryValidationError("Invalid record id", ["recordId: must be a non-blank string"]);
  }
  return value;
}

export function validateMemoryRecord(value: unknown, label = "record"): MemoryRecord {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid memory record", [`${label}: must be an object`]);
  }
  assertKnownKeys(
    value,
    [
      "id",
      "scope",
      "subject",
      "category",
      "categoryVersion",
      "key",
      "generation",
      "revision",
      "value",
      "source",
      "actor",
      "recordedAt",
      "validFrom",
      "validTo",
      "expiresAt",
    ],
    label,
    issues,
  );
  if (!nonBlankString(value.id)) issues.push(`${label}.id: must be a non-blank string`);
  if (!nonBlankString(value.category)) issues.push(`${label}.category: must be a non-blank string`);
  if (!nonBlankString(value.key)) issues.push(`${label}.key: must be a non-blank string`);
  if (
    typeof value.categoryVersion !== "number" ||
    !Number.isSafeInteger(value.categoryVersion) ||
    value.categoryVersion < 1
  ) {
    issues.push(`${label}.categoryVersion: must be a positive integer`);
  }
  try {
    validateScope(value.scope);
  } catch (error) {
    if (error instanceof MemoryValidationError) issues.push(...error.issues);
  }
  try {
    validateSubjectRef(value.subject);
  } catch (error) {
    if (error instanceof MemoryValidationError) issues.push(...error.issues);
  }
  try {
    validateActorRef(value.actor);
  } catch (error) {
    if (error instanceof MemoryValidationError) issues.push(...error.issues);
  }
  try {
    validateSourceRef(value.source);
  } catch (error) {
    if (error instanceof MemoryValidationError) issues.push(...error.issues);
  }
  for (const field of ["recordedAt", "validFrom", "expiresAt"] as const) {
    try {
      validateIsoInstant(value[field], `${label}.${field}`);
    } catch (error) {
      if (error instanceof MemoryValidationError) issues.push(...error.issues);
    }
  }
  if (value.validTo !== undefined) {
    try {
      validateIsoInstant(value.validTo, `${label}.validTo`);
    } catch (error) {
      if (error instanceof MemoryValidationError) issues.push(...error.issues);
    }
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid memory record", issues);
  return jsonClone(value) as unknown as MemoryRecord;
}

export function validatePositiveNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new MemoryValidationError("Invalid value", [`${label}: must be a positive finite number`]);
  }
  return value;
}

export function validateNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new MemoryValidationError("Invalid value", [
      `${label}: must be a non-negative integer`,
    ]);
  }
  return value;
}
