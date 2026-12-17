import { createHash, createHmac, randomBytes } from "node:crypto";
import type { AuthorizedCategoryGrant } from "../contracts/categories.js";
import {
  MemoryAuthorizationError,
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
} from "../contracts/errors.js";
import type {
  CandidateResult,
  CleanupSweepRequest,
  MemoryCleanupHook,
  MemoryStore,
  ScopedCorrectRequest,
  ScopedDeletionStatusRequest,
  ScopedForgetRequest,
  ScopedInspectRequest,
  ScopedListRequest,
  ScopedRecallRequest,
  ScopedRememberRequest,
  SearchableFieldPolicy,
} from "../contracts/store.js";
import type {
  ActorRef,
  CleanupReport,
  DeletionReceipt,
  MemoryCleanupTask,
  MemoryReceipt,
  MemoryRecord,
  MemoryVersion,
  Scope,
  SourceRef,
  SubjectRef,
} from "../contracts/types.js";
import { canonicalJson, jsonClone } from "../validation/canonical.js";
import {
  validateIsoInstant,
  validateOperationId,
  validatePositiveNumber,
  validateRecordId,
  validateSourceRef,
  validateVersion,
} from "../validation/validate.js";
import { extractDistinctTerms, matchedTermCount } from "../retrieval/text.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEDUP_WINDOW_MS = DAY_MS;
const DEFAULT_CANDIDATE_LIMIT = 200;

export interface InMemoryMemoryStoreOptions {
  /** Injectable cleanup executor used to prove cleanup failure/retry paths. */
  readonly cleanup?: MemoryCleanupHook;
  readonly deduplicationWindowMs?: number;
  readonly digestKey?: string | Uint8Array;
}

interface StoredHead {
  recordId: string;
  partitionKey: string;
  scope: Scope;
  subject: SubjectRef;
  category: string;
  categoryVersion: number;
  key: string;
  state: "active" | "forgotten" | "expired";
  generation: number;
  revision: number;
  current?: MemoryRecord;
  history: MemoryRecord[];
}

interface StoredReceipt {
  kind: "remember" | "correct" | "forget";
  digest: string;
  createdAtMs: number;
  receipt: MemoryReceipt | DeletionReceipt;
  recordId: string;
  generation: number;
  revision: number;
}

interface CleanupTaskInternal {
  id: string;
  kind: "forget" | "expire";
  recordId: string;
  generation: number;
  attempts: number;
  createdAtMs: number;
}

function scopeTuple(scope: Scope): readonly string[] {
  return [scope.tenantId, scope.projectId, scope.environment, scope.namespace];
}

function subjectTuple(subject: SubjectRef): readonly string[] {
  return [subject.type, subject.id];
}

function partitionKey(scope: Scope, subject: SubjectRef): string {
  return canonicalJson([...scopeTuple(scope), ...subjectTuple(subject)]);
}

function logicalKey(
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

function findGrant(
  authorized: { readonly categories: readonly AuthorizedCategoryGrant[] },
  categoryId: string,
  version: number,
): AuthorizedCategoryGrant | undefined {
  return authorized.categories.find(
    (grant) => grant.categoryId === categoryId && grant.version === version,
  );
}

function samePartition(authorized: { scope: Scope; subject: SubjectRef }, head: StoredHead): boolean {
  return head.partitionKey === partitionKey(authorized.scope, authorized.subject);
}

function parseMs(iso: string): number {
  return Date.parse(iso);
}

function isPhysicallyExpired(record: MemoryRecord, nowMs: number): boolean {
  if (nowMs >= parseMs(record.expiresAt)) return true;
  if (record.validTo !== undefined && nowMs >= parseMs(record.validTo)) return true;
  return false;
}

function isVisible(
  head: StoredHead,
  grant: AuthorizedCategoryGrant | undefined,
  nowMs: number,
): boolean {
  if (head.state !== "active" || !head.current || !grant) return false;
  if (grant.retentionDays !== undefined) {
    const capMs = parseMs(head.current.recordedAt) + grant.retentionDays * DAY_MS;
    if (nowMs >= capMs) return false;
  }
  if (nowMs < parseMs(head.current.validFrom)) return false;
  if (isPhysicallyExpired(head.current, nowMs)) return false;
  return true;
}

function receiptLedgerKey(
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

function actorKey(authorized: { actor: ActorRef; agentId?: string }): readonly (string | null)[] {
  return [
    authorized.actor.kind,
    authorized.actor.id,
    authorized.actor.onBehalfOf ?? null,
    authorized.agentId ?? null,
  ];
}

function recordTimes(record: MemoryRecord): string {
  return canonicalJson([
    record.expiresAt,
    record.validFrom,
    record.validTo ?? null,
    record.expiresAt,
  ]);
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly heads = new Map<string, StoredHead>();
  private readonly idsByLogicalKey = new Map<string, string>();
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly cleanupTasks = new Map<string, CleanupTaskInternal>();
  private readonly cleanupHook?: MemoryCleanupHook;
  private readonly deduplicationWindowMs: number;
  private readonly digestKey: Buffer;

  constructor(options: InMemoryMemoryStoreOptions = {}) {
    if (options.cleanup !== undefined && typeof options.cleanup !== "function") {
      throw new MemoryValidationError("Invalid store options", [
        "cleanup: must be a function",
      ]);
    }
    const windowMs = options.deduplicationWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
    if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new MemoryValidationError("Invalid store options", [
        "deduplicationWindowMs: must be a positive finite number",
      ]);
    }
    this.cleanupHook = options.cleanup;
    this.deduplicationWindowMs = windowMs;
    if (options.digestKey !== undefined) {
      this.digestKey =
        typeof options.digestKey === "string"
          ? Buffer.from(options.digestKey, "utf8")
          : Buffer.from(options.digestKey);
      if (this.digestKey.length === 0) {
        throw new MemoryValidationError("Invalid store options", [
          "digestKey: must not be empty",
        ]);
      }
    } else {
      this.digestKey = randomBytes(32);
    }
  }

  private digest(kind: string, payload: unknown): string {
    return createHmac("sha256", this.digestKey)
      .update(canonicalJson([kind, payload]))
      .digest("hex");
  }

  private assertOperation(
    authorized: { readonly operation: string },
    expected: string,
  ): void {
    if (authorized.operation !== expected) {
      throw new MemoryAuthorizationError("denied");
    }
  }

  private resolveReplay(
    kind: StoredReceipt["kind"],
    ledgerKey: string,
    digest: string,
    nowMs: number,
  ): MemoryReceipt | DeletionReceipt | undefined {
    const existing = this.receipts.get(ledgerKey);
    if (!existing) return undefined;
    if (existing.kind !== kind || existing.digest !== digest) {
      throw new MemoryConflictError("operation_reused");
    }
    if (nowMs - existing.createdAtMs > this.deduplicationWindowMs) {
      throw new MemoryConflictError("operation_expired");
    }
    const head = this.heads.get(existing.recordId);
    if (kind === "forget") {
      if (head && head.state === "forgotten" && head.generation === existing.generation) {
        return jsonClone(existing.receipt);
      }
      throw new MemoryConflictError("operation_closed");
    }
    if (
      head &&
      head.state === "active" &&
      head.generation === existing.generation
    ) {
      return jsonClone(existing.receipt);
    }
    throw new MemoryConflictError("operation_closed");
  }

  private storeReceipt(
    ledgerKey: string,
    kind: StoredReceipt["kind"],
    digest: string,
    nowMs: number,
    receipt: MemoryReceipt | DeletionReceipt,
  ): void {
    this.receipts.set(ledgerKey, {
      kind,
      digest,
      createdAtMs: nowMs,
      receipt: jsonClone(receipt),
      recordId: receipt.id,
      generation: receipt.generation,
      revision: receipt.revision,
    });
  }

  private enqueueCleanup(
    head: StoredHead,
    kind: "forget" | "expire",
    nowMs: number,
  ): void {
    const id = canonicalJson(["cleanup", head.recordId, head.generation, kind]);
    if (this.cleanupTasks.has(id)) return;
    this.cleanupTasks.set(id, {
      id,
      kind,
      recordId: head.recordId,
      generation: head.generation,
      attempts: 0,
      createdAtMs: nowMs,
    });
  }

  private expireIfRetentionElapsed(
    head: StoredHead,
    grant: AuthorizedCategoryGrant | undefined,
    nowMs: number,
  ): void {
    if (head.state !== "active" || !head.current || grant?.retentionDays === undefined) return;
    const capMs = parseMs(head.current.recordedAt) + grant.retentionDays * DAY_MS;
    if (nowMs >= capMs) this.moveHeadToInactive(head, "expired", nowMs);
  }

  private moveHeadToInactive(
    head: StoredHead,
    state: "forgotten" | "expired",
    nowMs: number,
  ): void {
    if (head.current) {
      head.history.push(head.current);
      head.current = undefined;
    }
    head.state = state;
    this.enqueueCleanup(head, state === "forgotten" ? "forget" : "expire", nowMs);
  }

  private buildRecord(
    head: StoredHead,
    generation: number,
    revision: number,
    categoryVersion: number,
    value: unknown,
    source: SourceRef,
    actor: ActorRef,
    now: string,
    nowMs: number,
    retentionDays: number,
  ): MemoryRecord {
    return {
      id: head.recordId,
      scope: jsonClone(head.scope),
      subject: jsonClone(head.subject),
      category: head.category,
      categoryVersion,
      key: head.key,
      generation,
      revision,
      value: structuredClone(value),
      source: jsonClone(source),
      actor: jsonClone(actor),
      recordedAt: now,
      validFrom: now,
      expiresAt: new Date(nowMs + retentionDays * DAY_MS).toISOString(),
    };
  }

  async remember(request: ScopedRememberRequest): Promise<MemoryReceipt> {
    this.assertOperation(request.authorized, "remember");
    const now = validateIsoInstant(request.now, "now");
    const nowMs = parseMs(now);
    const operationId = validateOperationId(request.operationId);
    validateSourceRef(request.source);
    validatePositiveNumber(request.retentionDays, "retentionDays");
    if (typeof request.categoryId !== "string" || request.categoryId.trim().length === 0) {
      throw new MemoryValidationError("Invalid memory target", [
        "categoryId: must be a non-blank string",
      ]);
    }
    if (typeof request.key !== "string" || request.key.trim().length === 0) {
      throw new MemoryValidationError("Invalid memory target", [
        "key: must be a non-blank string",
      ]);
    }
    const grant = findGrant(
      request.authorized,
      request.categoryId,
      request.categoryVersion,
    );
    if (!grant) throw new MemoryAuthorizationError("denied");

    const ledgerKey = receiptLedgerKey(request.authorized, operationId);
    const digest = this.digest("remember", {
      partition: partitionKey(request.authorized.scope, request.authorized.subject),
      actor: actorKey(request.authorized),
      categoryId: request.categoryId,
      categoryVersion: request.categoryVersion,
      key: request.key,
      value: request.value,
      source: request.source,
    });
    const replay = this.resolveReplay("remember", ledgerKey, digest, nowMs);
    if (replay) return replay as MemoryReceipt;

    const key = logicalKey(
      request.authorized.scope,
      request.authorized.subject,
      request.categoryId,
      request.key,
    );
    const existingId = this.idsByLogicalKey.get(key);
    let head = existingId ? this.heads.get(existingId) : undefined;
    if (head) {
      if (head.state === "active" && head.current) {
        const existingGrant = findGrant(
          request.authorized,
          head.category,
          head.categoryVersion,
        );
        this.expireIfRetentionElapsed(head, existingGrant, nowMs);
      }
      if (head.state === "active" && head.current) {
        if (!isPhysicallyExpired(head.current, nowMs)) {
          throw new MemoryConflictError("active_record_exists");
        }
        this.moveHeadToInactive(head, "expired", nowMs);
      }
    }
    if (!head) {
      const recordId = deriveRecordId(
        request.authorized.scope,
        request.authorized.subject,
        request.categoryId,
        request.key,
      );
      head = {
        recordId,
        partitionKey: partitionKey(
          request.authorized.scope,
          request.authorized.subject,
        ),
        scope: jsonClone(request.authorized.scope),
        subject: jsonClone(request.authorized.subject),
        category: request.categoryId,
        categoryVersion: request.categoryVersion,
        key: request.key,
        state: "active",
        generation: 0,
        revision: 0,
        history: [],
      };
      this.heads.set(recordId, head);
      this.idsByLogicalKey.set(key, recordId);
    }
    const generation = head.generation + 1;
    const revision = head.revision + 1;
    const record = this.buildRecord(
      head,
      generation,
      revision,
      request.categoryVersion,
      request.value,
      request.source,
      request.authorized.actor,
      now,
      nowMs,
      request.retentionDays,
    );
    head.state = "active";
    head.categoryVersion = request.categoryVersion;
    head.generation = generation;
    head.revision = revision;
    head.current = record;
    const receipt: MemoryReceipt = {
      id: head.recordId,
      operationId,
      generation,
      revision,
    };
    this.storeReceipt(ledgerKey, "remember", digest, nowMs, receipt);
    return jsonClone(receipt);
  }

  async correct(request: ScopedCorrectRequest): Promise<MemoryReceipt> {
    this.assertOperation(request.authorized, "correct");
    const now = validateIsoInstant(request.now, "now");
    const nowMs = parseMs(now);
    const operationId = validateOperationId(request.operationId);
    const recordId = validateRecordId(request.recordId);
    const expected = validateVersion(request.expected, "expected");
    validateSourceRef(request.source);
    validatePositiveNumber(request.retentionDays, "retentionDays");

    const ledgerKey = receiptLedgerKey(request.authorized, operationId);
    const digest = this.digest("correct", {
      recordId,
      expected,
      value: request.value,
      source: request.source,
    });
    const replay = this.resolveReplay("correct", ledgerKey, digest, nowMs);
    if (replay) return replay as MemoryReceipt;

    const head = this.heads.get(recordId);
    if (
      !head ||
      !samePartition(request.authorized, head) ||
      !findGrant(request.authorized, head.category, head.categoryVersion)
    ) {
      throw new MemoryNotFoundError();
    }
    const grant = findGrant(
      request.authorized,
      head.category,
      head.categoryVersion,
    );
    this.expireIfRetentionElapsed(head, grant, nowMs);
    if (!isVisible(head, grant, nowMs) || !head.current) {
      throw new MemoryNotFoundError();
    }
    if (
      expected.generation !== head.generation ||
      expected.revision !== head.revision
    ) {
      throw new MemoryConflictError("stale_version");
    }
    const currentSourceTime = head.current.source.occurredAt;
    if (
      currentSourceTime !== undefined &&
      request.source.occurredAt !== undefined &&
      parseMs(request.source.occurredAt) < parseMs(currentSourceTime)
    ) {
      throw new MemoryConflictError("backdated_source");
    }
    head.history.push({ ...head.current, validTo: now });
    const revision = head.revision + 1;
    const next = this.buildRecord(
      head,
      head.generation,
      revision,
      head.categoryVersion,
      request.value,
      request.source,
      request.authorized.actor,
      now,
      nowMs,
      request.retentionDays,
    );
    head.revision = revision;
    head.current = next;
    const receipt: MemoryReceipt = {
      id: head.recordId,
      operationId,
      generation: head.generation,
      revision,
    };
    this.storeReceipt(ledgerKey, "correct", digest, nowMs, receipt);
    return jsonClone(receipt);
  }

  async forget(request: ScopedForgetRequest): Promise<DeletionReceipt> {
    this.assertOperation(request.authorized, "forget");
    const now = validateIsoInstant(request.now, "now");
    const nowMs = parseMs(now);
    const operationId = validateOperationId(request.operationId);
    const recordId = validateRecordId(request.recordId);
    const expected = validateVersion(request.expected, "expected");

    const ledgerKey = receiptLedgerKey(request.authorized, operationId);
    const digest = this.digest("forget", { recordId, expected });
    const replay = this.resolveReplay("forget", ledgerKey, digest, nowMs);
    if (replay) return replay as DeletionReceipt;

    const head = this.heads.get(recordId);
    if (
      !head ||
      !samePartition(request.authorized, head) ||
      !findGrant(request.authorized, head.category, head.categoryVersion)
    ) {
      throw new MemoryNotFoundError();
    }
    const grant = findGrant(
      request.authorized,
      head.category,
      head.categoryVersion,
    );
    this.expireIfRetentionElapsed(head, grant, nowMs);
    if (!isVisible(head, grant, nowMs)) throw new MemoryNotFoundError();
    if (
      expected.generation !== head.generation ||
      expected.revision !== head.revision
    ) {
      throw new MemoryConflictError("stale_version");
    }
    const version: MemoryVersion = {
      generation: head.generation,
      revision: head.revision,
    };
    this.moveHeadToInactive(head, "forgotten", nowMs);
    const receipt: DeletionReceipt = {
      id: head.recordId,
      operationId,
      generation: version.generation,
      revision: version.revision,
      status: "pending",
      attempts: 0,
    };
    this.storeReceipt(ledgerKey, "forget", digest, nowMs, receipt);
    return jsonClone(receipt);
  }

  async inspect(request: ScopedInspectRequest): Promise<MemoryRecord | undefined> {
    this.assertOperation(request.authorized, "inspect");
    const nowMs = parseMs(validateIsoInstant(request.now, "now"));
    const recordId = validateRecordId(request.recordId);
    const head = this.heads.get(recordId);
    if (!head || !samePartition(request.authorized, head)) return undefined;
    const grant = findGrant(
      request.authorized,
      head.category,
      head.categoryVersion,
    );
    this.expireIfRetentionElapsed(head, grant, nowMs);
    if (!isVisible(head, grant, nowMs) || !head.current) return undefined;
    return jsonClone(head.current);
  }

  async list(request: ScopedListRequest): Promise<CandidateResult> {
    this.assertOperation(request.authorized, "list");
    const nowMs = parseMs(validateIsoInstant(request.now, "now"));
    const candidateLimit = this.validCandidateLimit(request.candidateLimit);
    const records: MemoryRecord[] = [];
    for (const head of this.heads.values()) {
      if (!samePartition(request.authorized, head)) continue;
      const grant = findGrant(
        request.authorized,
        head.category,
        head.categoryVersion,
      );
      this.expireIfRetentionElapsed(head, grant, nowMs);
      if (!isVisible(head, grant, nowMs) || !head.current) continue;
      records.push(jsonClone(head.current));
    }
    records.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const truncated = records.length > candidateLimit;
    return { records: records.slice(0, candidateLimit), truncated };
  }

  async queryCandidates(request: ScopedRecallRequest): Promise<CandidateResult> {
    this.assertOperation(request.authorized, "recall");
    const nowMs = parseMs(validateIsoInstant(request.now, "now"));
    const candidateLimit = this.validCandidateLimit(request.candidateLimit);
    const explicit = new Set(
      (request.keys ?? []).map((target) =>
        canonicalJson([target.categoryId, target.key]),
      ),
    );
    const terms = extractDistinctTerms(request.text ?? "");
    const fields: SearchableFieldPolicy = request.searchableFields;
    const candidates: Array<{
      record: MemoryRecord;
      explicit: boolean;
      recordedMs: number;
    }> = [];
    for (const head of this.heads.values()) {
      if (!samePartition(request.authorized, head)) continue;
      const grant = findGrant(
        request.authorized,
        head.category,
        head.categoryVersion,
      );
      this.expireIfRetentionElapsed(head, grant, nowMs);
      if (!isVisible(head, grant, nowMs) || !head.current) continue;
      const record = head.current;
      const isExplicit = explicit.has(canonicalJson([record.category, record.key]));
      const recordFields = fields[record.category]?.[record.key] ?? [];
      const hasLexicalMatch =
        terms.length > 0 && matchedTermCount(record.value, recordFields, terms) > 0;
      if (!isExplicit && !hasLexicalMatch) continue;
      candidates.push({
        record: jsonClone(record),
        explicit: isExplicit,
        recordedMs: parseMs(record.recordedAt),
      });
    }
    candidates.sort((left, right) => {
      if (left.explicit !== right.explicit) return left.explicit ? -1 : 1;
      if (left.recordedMs !== right.recordedMs) return right.recordedMs - left.recordedMs;
      return left.record.id < right.record.id
        ? -1
        : left.record.id > right.record.id
          ? 1
          : 0;
    });
    const truncated = candidates.length > candidateLimit;
    return {
      records: candidates.slice(0, candidateLimit).map((entry) => entry.record),
      truncated,
    };
  }

  async deletionStatus(
    request: ScopedDeletionStatusRequest,
  ): Promise<DeletionReceipt | undefined> {
    this.assertOperation(request.authorized, "inspect-deletion");
    validateIsoInstant(request.now, "now");
    const recordId = validateRecordId(request.recordId);
    const head = this.heads.get(recordId);
    if (!head || !samePartition(request.authorized, head)) return undefined;
    if (!findGrant(request.authorized, head.category, head.categoryVersion)) {
      return undefined;
    }
    let latest: DeletionReceipt | undefined;
    for (const stored of this.receipts.values()) {
      if (stored.kind !== "forget" || stored.recordId !== recordId) continue;
      const receipt = stored.receipt as DeletionReceipt;
      if (
        !latest ||
        receipt.generation > latest.generation ||
        (receipt.generation === latest.generation && receipt.revision > latest.revision)
      ) {
        latest = receipt;
      }
    }
    return latest ? jsonClone(latest) : undefined;
  }

  private validCandidateLimit(value: number): number {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      throw new MemoryValidationError("Invalid candidate limit", [
        "candidateLimit: must be a positive integer",
      ]);
    }
    return value === undefined ? DEFAULT_CANDIDATE_LIMIT : value;
  }

  private updateForgetReceipt(
    task: CleanupTaskInternal,
    status: DeletionReceipt["status"],
    now: string,
    attempts: number,
  ): void {
    for (const stored of this.receipts.values()) {
      if (
        stored.kind !== "forget" ||
        stored.recordId !== task.recordId ||
        stored.generation !== task.generation
      ) {
        continue;
      }
      const receipt = stored.receipt as DeletionReceipt;
      const updated: DeletionReceipt = {
        id: receipt.id,
        operationId: receipt.operationId,
        generation: receipt.generation,
        revision: receipt.revision,
        status,
        attempts,
        ...(status === "complete"
          ? { completedAt: now }
          : receipt.completedAt !== undefined
            ? { completedAt: receipt.completedAt }
            : {}),
      };
      stored.receipt = updated;
    }
  }

  async sweep(request: CleanupSweepRequest): Promise<CleanupReport> {
    const now = validateIsoInstant(request.now, "now");
    const nowMs = parseMs(now);
    const limit = request.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new MemoryValidationError("Invalid sweep request", [
        "limit: must be a positive integer",
      ]);
    }
    let expired = 0;
    for (const head of this.heads.values()) {
      if (head.state === "active" && head.current && isPhysicallyExpired(head.current, nowMs)) {
        this.moveHeadToInactive(head, "expired", nowMs);
        expired += 1;
      }
    }
    const tasks = [...this.cleanupTasks.values()]
      .sort((left, right) =>
        left.createdAtMs !== right.createdAtMs
          ? left.createdAtMs - right.createdAtMs
          : left.id < right.id
            ? -1
            : left.id > right.id
              ? 1
              : 0,
      )
      .slice(0, limit);
    let processed = 0;
    let completed = 0;
    let failed = 0;
    for (const task of tasks) {
      processed += 1;
      const publicTask: MemoryCleanupTask = {
        id: task.id,
        kind: task.kind,
        recordId: task.recordId,
        generation: task.generation,
        attempts: task.attempts,
      };
      try {
        if (this.cleanupHook) await this.cleanupHook(publicTask);
      } catch {
        task.attempts += 1;
        failed += 1;
        if (task.kind === "forget") {
          this.updateForgetReceipt(task, "failed-retryable", now, task.attempts);
        }
        continue;
      }
      const head = this.heads.get(task.recordId);
      if (head) {
        head.history = head.history.filter(
          (revision) => revision.generation !== task.generation,
        );
        if (head.current && head.current.generation === task.generation) {
          head.current = undefined;
        }
      }
      this.cleanupTasks.delete(task.id);
      completed += 1;
      if (task.kind === "forget") {
        this.updateForgetReceipt(task, "complete", now, task.attempts);
      }
    }
    return { expired, processed, completed, failed };
  }
}

export function createInMemoryMemoryStore(
  options: InMemoryMemoryStoreOptions = {},
): InMemoryMemoryStore {
  return new InMemoryMemoryStore(options);
}
