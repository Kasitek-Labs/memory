import { createHash } from "node:crypto";
import type { ActorRef, Scope, SubjectRef } from "../contracts/types.js";
import { canonicalJson } from "../validation/canonical.js";

export function scopeTuple(scope: Scope): readonly string[] {
  return [scope.tenantId, scope.projectId, scope.environment, scope.namespace];
}

export function subjectTuple(subject: SubjectRef): readonly string[] {
  return [subject.type, subject.id];
}

export function partitionKey(scope: Scope, subject: SubjectRef): string {
  return canonicalJson([...scopeTuple(scope), ...subjectTuple(subject)]);
}

export function logicalKey(
  scope: Scope,
  subject: SubjectRef,
  category: string,
  key: string,
): string {
  return canonicalJson([...scopeTuple(scope), ...subjectTuple(subject), category, key]);
}

export function deriveRecordId(
  scope: Scope,
  subject: SubjectRef,
  category: string,
  key: string,
): string {
  const digest = createHash("sha256")
    .update(logicalKey(scope, subject, category, key))
    .digest("hex");
  return `mem_${digest.slice(0, 32)}`;
}

export function receiptLedgerKey(
  authorized: {
    scope: Scope;
    subject: SubjectRef;
    actor: ActorRef;
    agentId?: string;
  },
  operationId: string,
): string {
  return canonicalJson([
    ...scopeTuple(authorized.scope),
    ...subjectTuple(authorized.subject),
    authorized.actor.kind,
    authorized.actor.id,
    authorized.actor.onBehalfOf ?? null,
    authorized.agentId ?? null,
    operationId,
  ]);
}

export function actorKey(authorized: {
  actor: ActorRef;
  agentId?: string;
}): string {
  return canonicalJson([
    authorized.actor.kind,
    authorized.actor.id,
    authorized.actor.onBehalfOf ?? null,
    authorized.agentId ?? null,
  ]);
}
