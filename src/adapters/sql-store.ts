import { createHmac, randomBytes } from "node:crypto";
import type { AuthorizedCategoryGrant } from "../contracts/categories.js";
import {
  MemoryAuthorizationError,
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
} from "../contracts/errors.js";
import type {
  CandidateResult,
  ImportedMemoryReceipt,
  ImportedMemoryRecordRequest,
  ImportedMemoryRecordResult,
  MemoryCleanupHook,
  MemoryStore,
  ScopedCorrectRequest,
  ScopedDeletionStatusRequest,
  ScopedForgetRequest,
  ScopedInspectRequest,
  ScopedListRequest,
  ScopedRecallRequest,
  ScopedRememberRequest,
} from "../contracts/store.js";
import type {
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
import {
  assertExpectedVersion,
  assertSourceNotBackdated,
  isRecordExpiredAt,
  isRecordRecallableAt,
  nextCorrectionVersion,
  nextCreateVersion,
} from "../lifecycle/transitions.js";
import {
  actorKey,
  deriveRecordId,
  logicalKey,
  partitionKey,
  receiptLedgerKey,
  scopeTuple,
  subjectTuple,
} from "../records/keys.js";
import {
  assertValidErasureJournal,
  validateErasureJournal,
  type ErasureJournal,
  type ErasureJournalExportOptions,
  type ErasureJournalStore,
  type ErasureMarker,
  type RestoreVerification,
} from "../restore/journal.js";
import { extractDistinctTerms, matchedTermCount } from "../retrieval/text.js";
import { canonicalJson, jsonClone } from "../validation/canonical.js";
import {
  validateActorRef,
  validateIsoInstant,
  validateOperationId,
  validatePositiveNumber,
  validateRecordId,
  validateScope,
  validateSourceRef,
  validateSubjectRef,
  validateVersion,
} from "../validation/validate.js";
import type { SqlDriver, SqlSession, SqlValue } from "./sql-driver.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEDUP_WINDOW_MS = DAY_MS;
const DEFAULT_LEASE_MS = 60_000;

export interface StoredRevisionChange {
  readonly partitionId: number;
  readonly storeId: string;
  readonly recordId: string;
  readonly generation: number;
  readonly revision: number;
  readonly previous?: { readonly generation: number; readonly revision: number };
  readonly category: string;
  readonly key: string;
  readonly now: string;
}

export interface FencedRecordChange {
  readonly partitionId: number;
  readonly storeId: string;
  readonly recordId: string;
  readonly generation: number;
  readonly revision: number;
  readonly kind: "forget" | "expire";
  readonly now: string;
}

export interface PurgedGenerationChange {
  readonly partitionId: number;
  readonly storeId: string;
  readonly recordId: string;
  readonly generation: number;
  readonly now: string;
}

export interface SqlMemoryStoreOptions {
  readonly storeId?: string;
  readonly digestKey?: string | Uint8Array;
  readonly cleanup?: MemoryCleanupHook;
  readonly deduplicationWindowMs?: number;
  readonly leaseMs?: number;
}

interface PartitionRow extends Record<string, unknown> {
  partition_id: number;
  store_id: string;
  tenant_id: string;
  project_id: string;
  environment: string;
  namespace: string;
  subject_type: string;
  subject_id: string;
  created_at: string;
}

interface HeadRow extends Record<string, unknown> {
  partition_id: number;
  category: string;
  key: string;
  record_id: string;
  category_version: number;
  state: "active" | "forgotten" | "expired";
  generation: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface RevisionRow extends Record<string, unknown> {
  partition_id: number;
  record_id: string;
  generation: number;
  revision: number;
  category_version: number;
  value_json: string;
  source_json: string;
  actor_json: string;
  recorded_at: string;
  valid_from: string;
  valid_to: string | null;
  expires_at: string;
}

interface HeadRevisionRow extends Record<string, unknown> {
  partition_id: number;
  category: string;
  key: string;
  record_id: string;
  category_version: number;
  state: "active" | "forgotten" | "expired";
  generation: number;
  revision: number;
  created_at: string;
  updated_at: string;
  value_json: string;
  source_json: string;
  actor_json: string;
  recorded_at: string;
  valid_from: string;
  valid_to: string | null;
  expires_at: string;
}

interface ReceiptRow extends Record<string, unknown> {
  partition_id: number;
  actor_key: string;
  operation_id: string;
  kind: "remember" | "correct" | "forget";
  digest: string;
  record_id: string;
  generation: number;
  revision: number;
  status: string | null;
  attempts: number;
  completed_at: string | null;
  created_at: string;
}

interface CleanupRow extends Record<string, unknown> {
  task_id: string;
  partition_id: number;
  record_id: string;
  generation: number;
  kind: "forget" | "expire";
  attempts: number;
  retry_at: string;
  lease_until: string | null;
  failure_code: string | null;
  created_at: string;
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

function normalizeInstant(value: unknown, label: string): string {
  return new Date(Date.parse(validateIsoInstant(value, label))).toISOString();
}

function partitionScope(row: PartitionRow): Scope {
  return {
    tenantId: row.tenant_id,
    projectId: row.project_id,
    environment: row.environment,
    namespace: row.namespace,
  };
}

function partitionSubject(row: PartitionRow): SubjectRef {
  return { type: row.subject_type, id: row.subject_id };
}

function buildRecord(
  partition: PartitionRow,
  head: HeadRow | HeadRevisionRow,
  revision: RevisionRow | HeadRevisionRow,
): MemoryRecord {
  const source = JSON.parse(String(revision.source_json)) as SourceRef;
  const actor = JSON.parse(String(revision.actor_json)) as MemoryRecord["actor"];
  const record: MemoryRecord = {
    id: head.record_id,
    scope: partitionScope(partition),
    subject: partitionSubject(partition),
    category: head.category,
    categoryVersion: revision.category_version,
    key: head.key,
    generation: revision.generation,
    revision: revision.revision,
    value: JSON.parse(String(revision.value_json)) as unknown,
    source,
    actor,
    recordedAt: String(revision.recorded_at),
    validFrom: String(revision.valid_from),
    ...(revision.valid_to !== null ? { validTo: String(revision.valid_to) } : {}),
    expiresAt: String(revision.expires_at),
  };
  return record;
}

function receiptFromRow(row: ReceiptRow): MemoryReceipt | DeletionReceipt {
  const base: MemoryReceipt = {
    id: row.record_id,
    operationId: row.operation_id,
    generation: row.generation,
    revision: row.revision,
  };
  if (row.kind !== "forget") return base;
  return {
    ...base,
    status: (row.status ?? "pending") as DeletionReceipt["status"],
    attempts: Number(row.attempts),
    ...(row.completed_at !== null ? { completedAt: String(row.completed_at) } : {}),
  };
}

function publicCleanupTask(row: CleanupRow): MemoryCleanupTask {
  return {
    id: row.task_id,
    kind: row.kind,
    recordId: row.record_id,
    generation: row.generation,
    attempts: Number(row.attempts),
  };
}

export class SqlMemoryStore implements MemoryStore, ErasureJournalStore {
  protected readonly driver: SqlDriver;
  protected readonly storeId: string;
  protected readonly cleanupHook?: MemoryCleanupHook;
  protected readonly deduplicationWindowMs: number;
  protected readonly leaseMs: number;
  private readonly explicitDigestKey?: Buffer;
  private cachedDigestKey?: Buffer;

  constructor(driver: SqlDriver, options: SqlMemoryStoreOptions) {
    this.driver = driver;
    const storeId = options.storeId ?? "default";
    if (typeof storeId !== "string" || storeId.trim().length === 0) {
      throw new MemoryValidationError("Invalid store options", [
        "storeId: must be a non-blank string",
      ]);
    }
    this.storeId = storeId;
    if (options.cleanup !== undefined && typeof options.cleanup !== "function") {
      throw new MemoryValidationError("Invalid store options", ["cleanup: must be a function"]);
    }
    this.cleanupHook = options.cleanup;
    const windowMs = options.deduplicationWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new MemoryValidationError("Invalid store options", [
        "deduplicationWindowMs: must be a positive finite number",
      ]);
    }
    if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new MemoryValidationError("Invalid store options", [
        "leaseMs: must be a positive finite number",
      ]);
    }
    this.deduplicationWindowMs = windowMs;
    this.leaseMs = leaseMs;
    if (options.digestKey !== undefined) {
      this.explicitDigestKey =
        typeof options.digestKey === "string"
          ? Buffer.from(options.digestKey, "utf8")
          : Buffer.from(options.digestKey);
      if (this.explicitDigestKey.length === 0) {
        throw new MemoryValidationError("Invalid store options", [
          "digestKey: must not be empty",
        ]);
      }
    }
  }

  protected async beforeReady(): Promise<void> {
    // Subclasses with asynchronous migration setup override this hook.
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  protected async withTransaction<T>(fn: (tx: SqlSession) => Promise<T>): Promise<T> {
    await this.beforeReady();
    return this.driver.transaction(fn);
  }

  /** Transactional hook for optional retrieval indexes after a revision is stored. */
  protected async afterRevisionStored(
    _tx: SqlSession,
    _change: StoredRevisionChange,
  ): Promise<void> {}

  /** Transactional hook invoked when a record generation is forgotten or expires. */
  protected async afterRecordFenced(
    _tx: SqlSession,
    _change: FencedRecordChange,
  ): Promise<void> {}

  /** Transactional hook invoked when erased/purged revision values are removed. */
  protected async afterGenerationPurged(
    _tx: SqlSession,
    _change: PurgedGenerationChange,
  ): Promise<void> {}

  private assertOperation(authorized: { readonly operation: string }, expected: string): void {
    if (authorized.operation !== expected) throw new MemoryAuthorizationError("denied");
  }

  private async digestKey(tx: SqlSession): Promise<Buffer> {
    if (this.explicitDigestKey) return this.explicitDigestKey;
    if (this.cachedDigestKey) {
      await tx.execute(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
        ["digest_key", this.cachedDigestKey.toString("hex")],
      );
      return this.cachedDigestKey;
    }
    const read = async (): Promise<string | undefined> => {
      const rows = await tx.queryRows<{ value: string }>(
        "SELECT value FROM meta WHERE key = ?",
        ["digest_key"],
      );
      return rows[0]?.value;
    };
    let value = await read();
    if (!value) {
      const candidate = randomBytes(32).toString("hex");
      await tx.execute(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
        ["digest_key", candidate],
      );
      value = await read();
    }
    if (!value) throw new MemoryValidationError("Memory store metadata is incomplete");
    this.cachedDigestKey = Buffer.from(value, "hex");
    return this.cachedDigestKey;
  }

  private async commandDigest(
    tx: SqlSession,
    kind: string,
    payload: unknown,
  ): Promise<string> {
    const key = await this.digestKey(tx);
    return createHmac("sha256", key).update(canonicalJson([kind, payload])).digest("hex");
  }

  private async findPartition(
    tx: SqlSession,
    scope: Scope,
    subject: SubjectRef,
  ): Promise<PartitionRow | undefined> {
    const rows = await tx.queryRows<PartitionRow>(
      `SELECT * FROM partitions
       WHERE store_id = ? AND tenant_id = ? AND project_id = ? AND environment = ?
         AND namespace = ? AND subject_type = ? AND subject_id = ?`,
      [this.storeId, ...scopeTuple(scope), ...subjectTuple(subject)],
    );
    return rows[0];
  }

  private async getOrCreatePartition(
    tx: SqlSession,
    storeId: string,
    scope: Scope,
    subject: SubjectRef,
    createdAt: string,
  ): Promise<PartitionRow> {
    const existing = await this.findPartitionForStore(tx, storeId, scope, subject);
    if (existing) return existing;
    await tx.execute(
      `INSERT INTO partitions(store_id, tenant_id, project_id, environment, namespace,
         subject_type, subject_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(store_id, tenant_id, project_id, environment, namespace, subject_type, subject_id)
       DO NOTHING`,
      [storeId, ...scopeTuple(scope), ...subjectTuple(subject), createdAt],
    );
    const created = await this.findPartitionForStore(tx, storeId, scope, subject);
    if (!created) throw new MemoryValidationError("Could not create memory partition");
    return created;
  }

  private async findPartitionForStore(
    tx: SqlSession,
    storeId: string,
    scope: Scope,
    subject: SubjectRef,
  ): Promise<PartitionRow | undefined> {
    const rows = await tx.queryRows<PartitionRow>(
      `SELECT * FROM partitions
       WHERE store_id = ? AND tenant_id = ? AND project_id = ? AND environment = ?
         AND namespace = ? AND subject_type = ? AND subject_id = ?`,
      [storeId, ...scopeTuple(scope), ...subjectTuple(subject)],
    );
    return rows[0];
  }

  private async getHeadByLogicalKey(
    tx: SqlSession,
    partitionId: number,
    category: string,
    key: string,
  ): Promise<HeadRow | undefined> {
    const rows = await tx.queryRows<HeadRow>(
      "SELECT * FROM heads WHERE partition_id = ? AND category = ? AND key = ?",
      [partitionId, category, key],
    );
    return rows[0];
  }

  private async getHeadByRecordId(
    tx: SqlSession,
    partitionId: number,
    recordId: string,
  ): Promise<HeadRow | undefined> {
    const rows = await tx.queryRows<HeadRow>(
      "SELECT * FROM heads WHERE partition_id = ? AND record_id = ?",
      [partitionId, recordId],
    );
    return rows[0];
  }

  private async getRevision(
    tx: SqlSession,
    head: HeadRow,
  ): Promise<RevisionRow | undefined> {
    const rows = await tx.queryRows<RevisionRow>(
      `SELECT * FROM revisions
       WHERE partition_id = ? AND record_id = ? AND generation = ? AND revision = ?`,
      [head.partition_id, head.record_id, head.generation, head.revision],
    );
    return rows[0];
  }

  private async enqueueCleanup(
    tx: SqlSession,
    head: HeadRow,
    kind: "forget" | "expire",
    nowIso: string,
  ): Promise<void> {
    const taskId = canonicalJson([
      "cleanup",
      head.partition_id,
      head.record_id,
      head.generation,
      kind,
    ]);
    await tx.execute(
      `INSERT INTO cleanup(task_id, partition_id, record_id, generation, kind,
         attempts, retry_at, lease_until, failure_code, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?)
       ON CONFLICT DO NOTHING`,
      [taskId, head.partition_id, head.record_id, head.generation, kind, nowIso, nowIso],
    );
  }

  private async fenceExpiredHead(
    tx: SqlSession,
    head: HeadRow,
    nowIso: string,
  ): Promise<HeadRow | undefined> {
    const updated = await tx.execute(
      `UPDATE heads SET state = 'expired', updated_at = ?
       WHERE partition_id = ? AND category = ? AND key = ? AND state = 'active'
         AND generation = ? AND revision = ?`,
      [
        nowIso,
        head.partition_id,
        head.category,
        head.key,
        head.generation,
        head.revision,
      ],
    );
    if (updated.changes === 0) return undefined;
    await this.enqueueCleanup(tx, head, "expire", nowIso);
    await this.afterRecordFenced(tx, {
      partitionId: head.partition_id,
      storeId: this.storeId,
      recordId: head.record_id,
      generation: head.generation,
      revision: head.revision,
      kind: "expire",
      now: nowIso,
    });
    return { ...head, state: "expired", updated_at: nowIso };
  }

  private async fenceIfExpired(
    tx: SqlSession,
    partition: PartitionRow,
    head: HeadRow,
    authorized: { readonly categories: readonly AuthorizedCategoryGrant[] },
    nowIso: string,
    nowMs: number,
  ): Promise<{ head: HeadRow; record?: MemoryRecord }> {
    let current = head;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (current.state !== "active") return { head: current };
      const revision = await this.getRevision(tx, current);
      if (!revision) return { head: current };
      const grant = findGrant(authorized, current.category, current.category_version);
      const record = buildRecord(partition, current, revision);
      if (!isRecordExpiredAt(record, nowMs, grant?.retentionDays)) {
        return { head: current, record };
      }
      const fenced = await this.fenceExpiredHead(tx, current, nowIso);
      if (fenced) return { head: fenced };
      const reloaded = await this.getHeadByRecordId(
        tx,
        current.partition_id,
        current.record_id,
      );
      if (!reloaded) return { head: current };
      current = reloaded;
    }
    return { head: current };
  }

  private async activeHeadRevisions(
    tx: SqlSession,
    partitionId: number,
  ): Promise<HeadRevisionRow[]> {
    return tx.queryRows<HeadRevisionRow>(
      `SELECT h.partition_id, h.category, h.key, h.record_id, h.category_version,
              h.state, h.generation, h.revision, h.created_at, h.updated_at,
              r.value_json, r.source_json, r.actor_json, r.recorded_at,
              r.valid_from, r.valid_to, r.expires_at
       FROM heads h
       JOIN revisions r
         ON r.partition_id = h.partition_id AND r.record_id = h.record_id
        AND r.generation = h.generation AND r.revision = h.revision
       WHERE h.partition_id = ? AND h.state = 'active'`,
      [partitionId],
    );
  }

  private async fencePartitionExpired(
    tx: SqlSession,
    partition: PartitionRow,
    grants: readonly AuthorizedCategoryGrant[],
    nowIso: string,
    nowMs: number,
  ): Promise<void> {
    const rows = await this.activeHeadRevisions(tx, partition.partition_id);
    for (const row of rows) {
      const grant = findGrant({ categories: grants }, row.category, row.category_version);
      if (!grant) continue;
      const record = buildRecord(partition, row, row);
      if (!isRecordExpiredAt(record, nowMs, grant.retentionDays)) continue;
      const head: HeadRow = {
        partition_id: row.partition_id,
        category: row.category,
        key: row.key,
        record_id: row.record_id,
        category_version: row.category_version,
        state: row.state,
        generation: row.generation,
        revision: row.revision,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
      await this.fenceExpiredHead(tx, head, nowIso);
    }
  }

  private async resolveReplay(
    tx: SqlSession,
    options: {
      kind: ReceiptRow["kind"];
      partitionId: number;
      actorKey: string;
      operationId: string;
      digest: string;
      nowMs: number;
    },
  ): Promise<MemoryReceipt | DeletionReceipt | undefined> {
    const rows = await tx.queryRows<ReceiptRow>(
      `SELECT * FROM receipts
       WHERE partition_id = ? AND actor_key = ? AND operation_id = ?`,
      [options.partitionId, options.actorKey, options.operationId],
    );
    const existing = rows[0];
    if (!existing) return undefined;
    if (existing.kind !== options.kind || existing.digest !== options.digest) {
      throw new MemoryConflictError("operation_reused");
    }
    if (options.nowMs - Date.parse(existing.created_at) > this.deduplicationWindowMs) {
      throw new MemoryConflictError("operation_expired");
    }
    const head = await this.getHeadByRecordId(tx, existing.partition_id, existing.record_id);
    if (options.kind === "forget") {
      if (head && head.state === "forgotten" && head.generation === existing.generation) {
        return jsonClone(receiptFromRow(existing));
      }
      throw new MemoryConflictError("operation_closed");
    }
    if (head && head.state === "active" && head.generation === existing.generation) {
      return jsonClone(receiptFromRow(existing));
    }
    throw new MemoryConflictError("operation_closed");
  }

  private async insertReceipt(
    tx: SqlSession,
    options: {
      partitionId: number;
      actorKey: string;
      operationId: string;
      kind: ReceiptRow["kind"];
      digest: string;
      receipt: MemoryReceipt;
      nowIso: string;
      deletion?: { status: DeletionReceipt["status"] };
    },
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO receipts(partition_id, actor_key, operation_id, kind, digest,
         record_id, generation, revision, status, attempts, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      [
        options.partitionId,
        options.actorKey,
        options.operationId,
        options.kind,
        options.digest,
        options.receipt.id,
        options.receipt.generation,
        options.receipt.revision,
        options.deletion?.status ?? null,
        options.nowIso,
      ],
    );
  }

  private validateCandidateLimit(value: number): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new MemoryValidationError("Invalid candidate limit", [
        "candidateLimit: must be a positive integer",
      ]);
    }
    return value;
  }

  async remember(request: ScopedRememberRequest): Promise<MemoryReceipt> {
    this.assertOperation(request.authorized, "remember");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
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
    const grant = findGrant(request.authorized, request.categoryId, request.categoryVersion);
    if (!grant) throw new MemoryAuthorizationError("denied");
    const recordId = deriveRecordId(
      request.authorized.scope,
      request.authorized.subject,
      request.categoryId,
      request.key,
    );
    return this.withTransaction(async (tx) => {
      const receiptKey = receiptLedgerKey(request.authorized, operationId);
      const recordLock = canonicalJson([
        this.storeId,
        ...scopeTuple(request.authorized.scope),
        ...subjectTuple(request.authorized.subject),
        recordId,
      ]);
      await tx.lock(receiptKey, 1);
      await tx.lock(recordLock, 2);
      const partition = await this.getOrCreatePartition(
        tx,
        this.storeId,
        request.authorized.scope,
        request.authorized.subject,
        nowIso,
      );
      const ledgerActor = actorKey(request.authorized);
      const digest = await this.commandDigest(tx, "remember", {
        partition: partitionKey(request.authorized.scope, request.authorized.subject),
        actor: ledgerActor,
        categoryId: request.categoryId,
        categoryVersion: request.categoryVersion,
        key: request.key,
        value: request.value,
        source: request.source,
      });
      const replay = await this.resolveReplay(tx, {
        kind: "remember",
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        digest,
        nowMs,
      });
      if (replay) return replay as MemoryReceipt;

      let head = await this.getHeadByLogicalKey(
        tx,
        partition.partition_id,
        request.categoryId,
        request.key,
      );
      if (head && head.state === "active") {
        const fenced = await this.fenceIfExpired(
          tx,
          partition,
          head,
          request.authorized,
          nowIso,
          nowMs,
        );
        head = fenced.head;
        if (head.state === "active") {
          throw new MemoryConflictError("active_record_exists");
        }
      }
      const version = nextCreateVersion(
        head
          ? { status: head.state, generation: head.generation, revision: head.revision }
          : undefined,
      );
      if (!head) {
        await tx.execute(
          `INSERT INTO heads(partition_id, category, key, record_id, category_version,
             state, generation, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
          [
            partition.partition_id,
            request.categoryId,
            request.key,
            recordId,
            request.categoryVersion,
            version.generation,
            version.revision,
            nowIso,
            nowIso,
          ],
        );
      } else {
        await tx.execute(
          `UPDATE heads SET category_version = ?, state = 'active',
             generation = ?, revision = ?, updated_at = ?
           WHERE partition_id = ? AND category = ? AND key = ?`,
          [
            request.categoryVersion,
            version.generation,
            version.revision,
            nowIso,
            partition.partition_id,
            request.categoryId,
            request.key,
          ],
        );
      }
      await tx.execute(
        `INSERT INTO revisions(partition_id, record_id, generation, revision, category_version,
           value_json, source_json, actor_json, recorded_at, valid_from, valid_to, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [
          partition.partition_id,
          recordId,
          version.generation,
          version.revision,
          request.categoryVersion,
          JSON.stringify(request.value),
          JSON.stringify(request.source),
          JSON.stringify(request.authorized.actor),
          nowIso,
          nowIso,
          new Date(nowMs + request.retentionDays * DAY_MS).toISOString(),
        ],
      );
      await this.afterRevisionStored(tx, {
        partitionId: partition.partition_id,
        storeId: this.storeId,
        recordId,
        generation: version.generation,
        revision: version.revision,
        category: request.categoryId,
        key: request.key,
        now: nowIso,
      });
      const receipt: MemoryReceipt = {
        id: recordId,
        operationId,
        generation: version.generation,
        revision: version.revision,
      };
      await this.insertReceipt(tx, {
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        kind: "remember",
        digest,
        receipt,
        nowIso,
      });
      return jsonClone(receipt);
    });
  }

  async correct(request: ScopedCorrectRequest): Promise<MemoryReceipt> {
    this.assertOperation(request.authorized, "correct");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
    const operationId = validateOperationId(request.operationId);
    const recordId = validateRecordId(request.recordId);
    const expected = validateVersion(request.expected, "expected");
    validateSourceRef(request.source);
    validatePositiveNumber(request.retentionDays, "retentionDays");
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) throw new MemoryNotFoundError();
      const receiptKey = receiptLedgerKey(request.authorized, operationId);
      const recordLock = canonicalJson([
        this.storeId,
        ...scopeTuple(request.authorized.scope),
        ...subjectTuple(request.authorized.subject),
        recordId,
      ]);
      await tx.lock(receiptKey, 1);
      await tx.lock(recordLock, 2);
      const ledgerActor = actorKey(request.authorized);
      const digest = await this.commandDigest(tx, "correct", {
        recordId,
        expected,
        value: request.value,
        source: request.source,
      });
      const replay = await this.resolveReplay(tx, {
        kind: "correct",
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        digest,
        nowMs,
      });
      if (replay) return replay as MemoryReceipt;

      const head = await this.getHeadByRecordId(tx, partition.partition_id, recordId);
      if (!head) throw new MemoryNotFoundError();
      const grant = findGrant(request.authorized, head.category, head.category_version);
      if (!grant) throw new MemoryNotFoundError();
      const fenced = await this.fenceIfExpired(
        tx,
        partition,
        head,
        request.authorized,
        nowIso,
        nowMs,
      );
      if (fenced.head.state !== "active" || !fenced.record) throw new MemoryNotFoundError();
      const version = nextCorrectionVersion(
        {
          status: fenced.head.state,
          generation: fenced.head.generation,
          revision: fenced.head.revision,
        },
        expected,
      );
      assertSourceNotBackdated(fenced.record.source, request.source);
      await tx.execute(
        `UPDATE revisions SET valid_to = ?
         WHERE partition_id = ? AND record_id = ? AND generation = ? AND revision = ?`,
        [nowIso, partition.partition_id, recordId, fenced.head.generation, fenced.head.revision],
      );
      await tx.execute(
        `INSERT INTO revisions(partition_id, record_id, generation, revision, category_version,
           value_json, source_json, actor_json, recorded_at, valid_from, valid_to, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [
          partition.partition_id,
          recordId,
          version.generation,
          version.revision,
          fenced.head.category_version,
          JSON.stringify(request.value),
          JSON.stringify(request.source),
          JSON.stringify(request.authorized.actor),
          nowIso,
          nowIso,
          new Date(nowMs + request.retentionDays * DAY_MS).toISOString(),
        ],
      );
      await tx.execute(
        `UPDATE heads SET state = 'active', revision = ?, updated_at = ?
         WHERE partition_id = ? AND category = ? AND key = ?`,
        [version.revision, nowIso, partition.partition_id, fenced.head.category, fenced.head.key],
      );
      await this.afterRevisionStored(tx, {
        partitionId: partition.partition_id,
        storeId: this.storeId,
        recordId,
        generation: version.generation,
        revision: version.revision,
        previous: {
          generation: fenced.head.generation,
          revision: fenced.head.revision,
        },
        category: fenced.head.category,
        key: fenced.head.key,
        now: nowIso,
      });
      const receipt: MemoryReceipt = {
        id: recordId,
        operationId,
        generation: version.generation,
        revision: version.revision,
      };
      await this.insertReceipt(tx, {
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        kind: "correct",
        digest,
        receipt,
        nowIso,
      });
      return jsonClone(receipt);
    });
  }

  async forget(request: ScopedForgetRequest): Promise<DeletionReceipt> {
    this.assertOperation(request.authorized, "forget");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
    const operationId = validateOperationId(request.operationId);
    const recordId = validateRecordId(request.recordId);
    const expected = validateVersion(request.expected, "expected");
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) throw new MemoryNotFoundError();
      const receiptKey = receiptLedgerKey(request.authorized, operationId);
      const recordLock = canonicalJson([
        this.storeId,
        ...scopeTuple(request.authorized.scope),
        ...subjectTuple(request.authorized.subject),
        recordId,
      ]);
      await tx.lock(receiptKey, 1);
      await tx.lock(recordLock, 2);
      const ledgerActor = actorKey(request.authorized);
      const digest = await this.commandDigest(tx, "forget", { recordId, expected });
      const replay = await this.resolveReplay(tx, {
        kind: "forget",
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        digest,
        nowMs,
      });
      if (replay) return replay as DeletionReceipt;

      const head = await this.getHeadByRecordId(tx, partition.partition_id, recordId);
      if (!head) throw new MemoryNotFoundError();
      const grant = findGrant(request.authorized, head.category, head.category_version);
      if (!grant) throw new MemoryNotFoundError();
      const fenced = await this.fenceIfExpired(
        tx,
        partition,
        head,
        request.authorized,
        nowIso,
        nowMs,
      );
      if (fenced.head.state !== "active" || !fenced.record) throw new MemoryNotFoundError();
      const fencedGrant = findGrant(
        request.authorized,
        fenced.head.category,
        fenced.head.category_version,
      );
      if (!fencedGrant) throw new MemoryNotFoundError();
      if (!isRecordRecallableAt(fenced.record, nowMs, fencedGrant.retentionDays)) {
        throw new MemoryNotFoundError();
      }
      assertExpectedVersion(fenced.head, expected);
      const version: MemoryVersion = {
        generation: fenced.head.generation,
        revision: fenced.head.revision,
      };
      await tx.execute(
        `UPDATE heads SET state = 'forgotten', updated_at = ?
         WHERE partition_id = ? AND category = ? AND key = ?`,
        [nowIso, partition.partition_id, fenced.head.category, fenced.head.key],
      );
      await tx.execute(
        `INSERT INTO erasures(partition_id, record_id, generation, deleted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(partition_id, record_id, generation) DO NOTHING`,
        [partition.partition_id, recordId, version.generation, nowIso],
      );
      await this.enqueueCleanup(tx, fenced.head, "forget", nowIso);
      await this.afterRecordFenced(tx, {
        partitionId: partition.partition_id,
        storeId: this.storeId,
        recordId,
        generation: version.generation,
        revision: version.revision,
        kind: "forget",
        now: nowIso,
      });
      const receipt: DeletionReceipt = {
        id: recordId,
        operationId,
        generation: version.generation,
        revision: version.revision,
        status: "pending",
        attempts: 0,
      };
      await this.insertReceipt(tx, {
        partitionId: partition.partition_id,
        actorKey: ledgerActor,
        operationId,
        kind: "forget",
        digest,
        receipt,
        nowIso,
        deletion: { status: "pending" },
      });
      return jsonClone(receipt);
    });
  }

  async inspect(request: ScopedInspectRequest): Promise<MemoryRecord | undefined> {
    this.assertOperation(request.authorized, "inspect");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
    const recordId = validateRecordId(request.recordId);
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) return undefined;
      const head = await this.getHeadByRecordId(tx, partition.partition_id, recordId);
      if (!head) return undefined;
      const recordLock = canonicalJson([
        this.storeId,
        ...scopeTuple(request.authorized.scope),
        ...subjectTuple(request.authorized.subject),
        recordId,
      ]);
      await tx.lock(recordLock, 2);
      const grant = findGrant(request.authorized, head.category, head.category_version);
      if (!grant) return undefined;
      const fenced = await this.fenceIfExpired(
        tx,
        partition,
        head,
        request.authorized,
        nowIso,
        nowMs,
      );
      if (fenced.head.state !== "active" || !fenced.record) return undefined;
      const fencedGrant = findGrant(
        request.authorized,
        fenced.head.category,
        fenced.head.category_version,
      );
      if (!fencedGrant) return undefined;
      if (!isRecordRecallableAt(fenced.record, nowMs, fencedGrant.retentionDays)) return undefined;
      return jsonClone(fenced.record);
    });
  }

  async list(request: ScopedListRequest): Promise<CandidateResult> {
    this.assertOperation(request.authorized, "list");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
    const candidateLimit = this.validateCandidateLimit(request.candidateLimit);
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) return { records: [], truncated: false };
      await this.fencePartitionExpired(
        tx,
        partition,
        request.authorized.categories,
        nowIso,
        nowMs,
      );
      const rows = await this.activeHeadRevisions(tx, partition.partition_id);
      const records: MemoryRecord[] = [];
      for (const row of rows) {
        const grant = findGrant(
          request.authorized,
          row.category,
          row.category_version,
        );
        if (!grant) continue;
        const record = buildRecord(partition, row, row);
        if (!isRecordRecallableAt(record, nowMs, grant.retentionDays)) continue;
        records.push(jsonClone(record));
      }
      records.sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      );
      return {
        records: records.slice(0, candidateLimit),
        truncated: records.length > candidateLimit,
      };
    });
  }

  async queryCandidates(request: ScopedRecallRequest): Promise<CandidateResult> {
    this.assertOperation(request.authorized, "recall");
    const nowIso = normalizeInstant(request.now, "now");
    const nowMs = Date.parse(nowIso);
    const candidateLimit = this.validateCandidateLimit(request.candidateLimit);
    const explicit = new Set(
      (request.keys ?? []).map((target) =>
        canonicalJson([target.categoryId, target.key]),
      ),
    );
    const terms = extractDistinctTerms(request.text ?? "");
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) return { records: [], truncated: false };
      await this.fencePartitionExpired(
        tx,
        partition,
        request.authorized.categories,
        nowIso,
        nowMs,
      );
      const rows = await this.activeHeadRevisions(tx, partition.partition_id);
      const candidates: Array<{
        record: MemoryRecord;
        explicit: boolean;
        recordedMs: number;
      }> = [];
      for (const row of rows) {
        const grant = findGrant(request.authorized, row.category, row.category_version);
        if (!grant) continue;
        const record = buildRecord(partition, row, row);
        if (!isRecordRecallableAt(record, nowMs, grant.retentionDays)) continue;
        const isExplicit = explicit.has(canonicalJson([record.category, record.key]));
        const fields = request.searchableFields[record.category]?.[record.key] ?? [];
        const lexical = terms.length > 0 && matchedTermCount(record.value, fields, terms) > 0;
        if (!isExplicit && !lexical) continue;
        candidates.push({
          record,
          explicit: isExplicit,
          recordedMs: Date.parse(record.recordedAt),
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
      return {
        records: candidates.slice(0, candidateLimit).map((entry) => entry.record),
        truncated: candidates.length > candidateLimit,
      };
    });
  }

  async deletionStatus(
    request: ScopedDeletionStatusRequest,
  ): Promise<DeletionReceipt | undefined> {
    this.assertOperation(request.authorized, "inspect-deletion");
    validateIsoInstant(request.now, "now");
    const recordId = validateRecordId(request.recordId);
    return this.withTransaction(async (tx) => {
      const partition = await this.findPartition(
        tx,
        request.authorized.scope,
        request.authorized.subject,
      );
      if (!partition) return undefined;
      const head = await this.getHeadByRecordId(tx, partition.partition_id, recordId);
      if (!head) return undefined;
      if (!findGrant(request.authorized, head.category, head.category_version)) {
        return undefined;
      }
      const rows = await tx.queryRows<ReceiptRow>(
        `SELECT * FROM receipts
         WHERE partition_id = ? AND record_id = ? AND kind = 'forget'
         ORDER BY generation DESC, revision DESC, created_at DESC
         LIMIT 1`,
        [partition.partition_id, recordId],
      );
      return rows[0]
        ? (jsonClone(receiptFromRow(rows[0])) as DeletionReceipt)
        : undefined;
    });
  }

  /**
   * Offline migration/restore hook. Inserts a legacy head, its current
   * revision (never a forgotten value), optional erasure fence/cleanup task
   * and one replayable receipt. Repeating the same snapshot is idempotent.
   */
  async importRecord(
    request: ImportedMemoryRecordRequest,
  ): Promise<ImportedMemoryRecordResult> {
    const scope = validateScope(request.scope);
    const subject = validateSubjectRef(request.subject);
    const recordId = validateRecordId(request.recordId);
    if (typeof request.categoryId !== "string" || request.categoryId.trim().length === 0) {
      throw new MemoryValidationError("Invalid imported record", [
        "categoryId: must be a non-blank string",
      ]);
    }
    if (typeof request.key !== "string" || request.key.trim().length === 0) {
      throw new MemoryValidationError("Invalid imported record", [
        "key: must be a non-blank string",
      ]);
    }
    for (const [field, value] of [
      ["categoryVersion", request.categoryVersion],
      ["generation", request.generation],
      ["revision", request.revision],
    ] as const) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new MemoryValidationError("Invalid imported record", [
          `${field}: must be a positive integer`,
        ]);
      }
    }
    if (!["active", "forgotten", "expired"].includes(request.state)) {
      throw new MemoryValidationError("Invalid imported record", ["state: invalid value"]);
    }
    const createdAt = validateIsoInstant(request.createdAt, "createdAt");
    const updatedAt = validateIsoInstant(request.updatedAt, "updatedAt");
    if (request.state === "active" && !request.current) {
      throw new MemoryValidationError("Invalid imported record", [
        "current: required for an active record",
      ]);
    }
    if (request.state !== "active" && request.current) {
      throw new MemoryValidationError("Invalid imported record", [
        "current: must not carry a value for a forgotten or expired record",
      ]);
    }
    let current: {
      value: unknown;
      source: SourceRef;
      actor: ReturnType<typeof validateActorRef>;
      recordedAt: string;
      validFrom: string;
      validTo?: string;
      expiresAt: string;
    } | undefined;
    if (request.current) {
      canonicalJson(request.current.value, "current.value");
      const source = validateSourceRef(request.current.source);
      const actor = validateActorRef(request.current.actor);
      const recordedAt = validateIsoInstant(request.current.recordedAt, "current.recordedAt");
      const validFrom = validateIsoInstant(request.current.validFrom, "current.validFrom");
      const validTo =
        request.current.validTo !== undefined
          ? validateIsoInstant(request.current.validTo, "current.validTo")
          : undefined;
      const expiresAt = validateIsoInstant(request.current.expiresAt, "current.expiresAt");
      current = {
        value: request.current.value,
        source,
        actor,
        recordedAt,
        validFrom,
        expiresAt,
        ...(validTo !== undefined ? { validTo } : {}),
      };
    }
    let receipt: ImportedMemoryReceipt | undefined;
    if (request.receipt) {
      const candidate = request.receipt;
      const operationId = validateOperationId(candidate.operationId);
      if (!["remember", "correct", "forget"].includes(candidate.kind)) {
        throw new MemoryValidationError("Invalid imported receipt", ["kind: invalid value"]);
      }
      const receiptCreatedAt = validateIsoInstant(candidate.createdAt, "receipt.createdAt");
      if (candidate.generation !== request.generation || candidate.revision !== request.revision) {
        throw new MemoryValidationError("Invalid imported receipt", [
          "generation/revision: must match the imported head",
        ]);
      }
      const receiptActor = validateActorRef(candidate.actor);
      if (
        candidate.status !== undefined &&
        !["pending", "complete", "failed-retryable"].includes(candidate.status)
      ) {
        throw new MemoryValidationError("Invalid imported receipt", ["status: invalid value"]);
      }
      const attempts = candidate.attempts ?? 0;
      if (!Number.isSafeInteger(attempts) || attempts < 0) {
        throw new MemoryValidationError("Invalid imported receipt", [
          "attempts: must be a non-negative integer",
        ]);
      }
      const completedAt =
        candidate.completedAt !== undefined
          ? validateIsoInstant(candidate.completedAt, "receipt.completedAt")
          : undefined;
      if (!candidate.replay) {
        throw new MemoryValidationError("Invalid imported receipt", [
          "replay: command inputs are required",
        ]);
      }
      if (candidate.replay.expected !== undefined) {
        validateVersion(candidate.replay.expected, "replay.expected");
      }
      if (candidate.replay.source !== undefined) {
        validateSourceRef(candidate.replay.source);
      }
      receipt = {
        actor: receiptActor,
        ...(candidate.agentId !== undefined ? { agentId: candidate.agentId } : {}),
        operationId,
        kind: candidate.kind,
        generation: candidate.generation,
        revision: candidate.revision,
        createdAt: receiptCreatedAt,
        ...(candidate.status !== undefined ? { status: candidate.status } : {}),
        attempts,
        ...(completedAt !== undefined ? { completedAt } : {}),
        replay: {
          ...(candidate.replay.expected !== undefined
            ? { expected: validateVersion(candidate.replay.expected, "replay.expected") }
            : {}),
          ...(candidate.replay.value !== undefined
            ? { value: candidate.replay.value }
            : {}),
          ...(candidate.replay.source !== undefined
            ? { source: validateSourceRef(candidate.replay.source) }
            : {}),
        },
      };
    }
    let pendingCleanup: ImportedMemoryRecordRequest["pendingCleanup"];
    if (request.pendingCleanup) {
      const cleanup = request.pendingCleanup;
      if (!["forget", "expire"].includes(cleanup.kind)) {
        throw new MemoryValidationError("Invalid imported cleanup", ["kind: invalid value"]);
      }
      if (!Number.isSafeInteger(cleanup.attempts) || cleanup.attempts < 0) {
        throw new MemoryValidationError("Invalid imported cleanup", [
          "attempts: must be a non-negative integer",
        ]);
      }
      const cleanupCreatedAt = validateIsoInstant(cleanup.createdAt, "pendingCleanup.createdAt");
      const retryAt =
        cleanup.retryAt !== undefined
          ? validateIsoInstant(cleanup.retryAt, "pendingCleanup.retryAt")
          : cleanupCreatedAt;
      pendingCleanup = {
        kind: cleanup.kind,
        attempts: cleanup.attempts,
        createdAt: cleanupCreatedAt,
        retryAt,
      };
    }
    const erasedAt =
      request.erasedAt !== undefined
        ? validateIsoInstant(request.erasedAt, "erasedAt")
        : undefined;

    return this.withTransaction(async (tx) => {
      const partition = await this.getOrCreatePartition(
        tx,
        this.storeId,
        scope,
        subject,
        createdAt,
      );
      const existing = await this.getHeadByRecordId(tx, partition.partition_id, recordId);
      if (existing) {
        if (
          existing.category !== request.categoryId ||
          existing.key !== request.key ||
          existing.category_version !== request.categoryVersion ||
          existing.state !== request.state ||
          existing.generation !== request.generation ||
          existing.revision !== request.revision
        ) {
          throw new MemoryValidationError("Import conflict", [
            `record "${recordId}" already exists with different state`,
          ]);
        }
        return {
          recordId,
          generation: existing.generation,
          revision: existing.revision,
          inserted: false,
        };
      }
      const logical = await this.getHeadByLogicalKey(
        tx,
        partition.partition_id,
        request.categoryId,
        request.key,
      );
      if (logical) {
        throw new MemoryValidationError("Import conflict", [
          `logical key "${request.categoryId}/${request.key}" already has record "${logical.record_id}"`,
        ]);
      }
      await tx.execute(
        `INSERT INTO heads(partition_id, category, key, record_id, category_version,
           state, generation, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          partition.partition_id,
          request.categoryId,
          request.key,
          recordId,
          request.categoryVersion,
          request.state,
          request.generation,
          request.revision,
          createdAt,
          updatedAt,
        ],
      );
      if (current) {
        await tx.execute(
          `INSERT INTO revisions(partition_id, record_id, generation, revision, category_version,
             value_json, source_json, actor_json, recorded_at, valid_from, valid_to, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            partition.partition_id,
            recordId,
            request.generation,
            request.revision,
            request.categoryVersion,
            JSON.stringify(current.value),
            JSON.stringify(current.source),
            JSON.stringify(current.actor),
            current.recordedAt,
            current.validFrom,
            current.validTo ?? null,
            current.expiresAt,
          ],
        );
      }
      if (request.state !== "active" && erasedAt !== undefined) {
        await tx.execute(
          `INSERT INTO erasures(partition_id, record_id, generation, deleted_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(partition_id, record_id, generation) DO NOTHING`,
          [partition.partition_id, recordId, request.generation, erasedAt],
        );
      }
      if (pendingCleanup) {
        const taskId = `import:${this.storeId}:${recordId}:${request.generation}:${pendingCleanup.kind}`;
        await tx.execute(
          `INSERT INTO cleanup(task_id, partition_id, record_id, generation, kind, attempts,
             retry_at, lease_until, failure_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
          [
            taskId,
            partition.partition_id,
            recordId,
            request.generation,
            pendingCleanup.kind,
            pendingCleanup.attempts,
            pendingCleanup.retryAt ?? pendingCleanup.createdAt,
            pendingCleanup.createdAt,
          ],
        );
      }
      if (receipt) {
        const ledgerActor = actorKey({
          actor: receipt.actor,
          ...(receipt.agentId !== undefined ? { agentId: receipt.agentId } : {}),
        });
        let digest: string;
        if (receipt.kind === "remember") {
          if (receipt.replay?.source === undefined || receipt.replay.value === undefined) {
            throw new MemoryValidationError("Invalid imported receipt", [
              "replay.source and replay.value are required for remember",
            ]);
          }
          digest = await this.commandDigest(tx, "remember", {
            partition: partitionKey(scope, subject),
            actor: ledgerActor,
            categoryId: request.categoryId,
            categoryVersion: request.categoryVersion,
            key: request.key,
            value: receipt.replay.value,
            source: receipt.replay.source,
          });
        } else if (receipt.kind === "correct") {
          if (
            receipt.replay?.expected === undefined ||
            receipt.replay.source === undefined ||
            receipt.replay.value === undefined
          ) {
            throw new MemoryValidationError("Invalid imported receipt", [
              "replay.expected, replay.value and replay.source are required for correct",
            ]);
          }
          digest = await this.commandDigest(tx, "correct", {
            recordId,
            expected: receipt.replay.expected,
            value: receipt.replay.value,
            source: receipt.replay.source,
          });
        } else {
          if (receipt.replay?.expected === undefined) {
            throw new MemoryValidationError("Invalid imported receipt", [
              "replay.expected is required for forget",
            ]);
          }
          digest = await this.commandDigest(tx, "forget", {
            recordId,
            expected: receipt.replay.expected,
          });
        }
        await tx.execute(
          `INSERT INTO receipts(partition_id, actor_key, operation_id, kind, digest,
             record_id, generation, revision, status, attempts, completed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            partition.partition_id,
            ledgerActor,
            receipt.operationId,
            receipt.kind,
            digest,
            recordId,
            receipt.generation,
            receipt.revision,
            receipt.status ?? null,
            receipt.attempts ?? 0,
            receipt.completedAt ?? null,
            receipt.createdAt,
          ],
        );
      }
      return {
        recordId,
        generation: request.generation,
        revision: request.revision,
        inserted: true,
      };
    });
  }

  async sweep(request: { readonly now: string; readonly limit?: number }): Promise<CleanupReport> {
    const nowIso = normalizeInstant(request.now, "now");
    const limit = request.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new MemoryValidationError("Invalid sweep request", [
        "limit: must be a positive integer",
      ]);
    }
    const leaseUntil = new Date(Date.parse(nowIso) + this.leaseMs).toISOString();
    const claim = await this.withTransaction(async (tx) => {
      const expiredRows = await tx.queryRows<HeadRevisionRow>(
        `SELECT h.partition_id, h.category, h.key, h.record_id, h.category_version,
                h.state, h.generation, h.revision, h.created_at, h.updated_at,
                r.value_json, r.source_json, r.actor_json, r.recorded_at,
                r.valid_from, r.valid_to, r.expires_at
         FROM heads h
         JOIN revisions r
           ON r.partition_id = h.partition_id AND r.record_id = h.record_id
          AND r.generation = h.generation AND r.revision = h.revision
         WHERE h.state = 'active'
           AND (r.expires_at <= ? OR (r.valid_to IS NOT NULL AND r.valid_to <= ?))`,
        [nowIso, nowIso],
      );
      let expired = 0;
      for (const row of expiredRows) {
        const head: HeadRow = {
          partition_id: row.partition_id,
          category: row.category,
          key: row.key,
          record_id: row.record_id,
          category_version: row.category_version,
          state: row.state,
          generation: row.generation,
          revision: row.revision,
          created_at: row.created_at,
          updated_at: row.updated_at,
        };
        const fenced = await this.fenceExpiredHead(tx, head, nowIso);
        if (fenced) expired += 1;
      }
      const due = await tx.queryRows<CleanupRow>(
        `SELECT * FROM cleanup
         WHERE retry_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
         ORDER BY created_at, task_id
         LIMIT ?${this.driver.cleanupLockClause}`,
        [nowIso, nowIso, limit],
      );
      for (const task of due) {
        await tx.execute(
          `UPDATE cleanup SET lease_until = ?
           WHERE task_id = ? AND (lease_until IS NULL OR lease_until <= ?)`,
          [leaseUntil, task.task_id, nowIso],
        );
      }
      return { expired, tasks: due };
    });

    let completed = 0;
    let failed = 0;
    for (const task of claim.tasks) {
      const publicTask = publicCleanupTask(task);
      try {
        if (this.cleanupHook) await this.cleanupHook(publicTask);
      } catch {
        await this.withTransaction(async (tx) => {
          const rows = await tx.queryRows<{ attempts: number }>(
            `UPDATE cleanup
             SET attempts = attempts + 1, retry_at = ?, lease_until = NULL,
                 failure_code = 'cleanup_failed'
             WHERE task_id = ?
             RETURNING attempts`,
            [nowIso, task.task_id],
          );
          const attempts = Number(rows[0]?.attempts ?? task.attempts + 1);
          await tx.execute(
            `UPDATE receipts SET status = 'failed-retryable', attempts = ?, completed_at = NULL
             WHERE partition_id = ? AND record_id = ? AND generation = ? AND kind = 'forget'`,
            [attempts, task.partition_id, task.record_id, task.generation],
          );
        });
        failed += 1;
        continue;
      }
      await this.withTransaction(async (tx) => {
        await tx.execute(
          `DELETE FROM revisions
           WHERE partition_id = ? AND record_id = ? AND generation = ?`,
          [task.partition_id, task.record_id, task.generation],
        );
        await this.afterGenerationPurged(tx, {
          partitionId: task.partition_id,
          storeId: this.storeId,
          recordId: task.record_id,
          generation: Number(task.generation),
          now: nowIso,
        });
        await tx.execute("DELETE FROM cleanup WHERE task_id = ?", [task.task_id]);
        await tx.execute(
          `UPDATE receipts SET status = 'complete', attempts = ?, completed_at = ?
           WHERE partition_id = ? AND record_id = ? AND generation = ? AND kind = 'forget'`,
          [task.attempts, nowIso, task.partition_id, task.record_id, task.generation],
        );
      });
      completed += 1;
    }
    return {
      expired: claim.expired,
      processed: claim.tasks.length,
      completed,
      failed,
    };
  }

  async exportErasures(
    options: ErasureJournalExportOptions = {},
  ): Promise<ErasureJournal> {
    const since = options.sinceEventId ?? 0;
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new MemoryValidationError("Invalid erasure export", [
        "sinceEventId: must be a non-negative integer",
      ]);
    }
    return this.withTransaction(async (tx) => {
      const rows = await tx.queryRows<
        Record<string, unknown> & {
          event_id: number;
          record_id: string;
          generation: number;
          deleted_at: string;
          store_id: string;
          tenant_id: string;
          project_id: string;
          environment: string;
          namespace: string;
          subject_type: string;
          subject_id: string;
        }
      >(
        `SELECT e.event_id, e.record_id, e.generation, e.deleted_at,
                p.store_id, p.tenant_id, p.project_id, p.environment, p.namespace,
                p.subject_type, p.subject_id
         FROM erasures e
         JOIN partitions p ON p.partition_id = e.partition_id
         ORDER BY e.event_id ASC`,
      );
      const maxEvent = rows.length > 0 ? Number(rows[rows.length - 1]!.event_id) : 0;
      const markers: ErasureMarker[] = rows
        .filter((row) => Number(row.event_id) > since)
        .map((row) => ({
          eventId: Number(row.event_id),
          storeId: String(row.store_id),
          scope: {
            tenantId: String(row.tenant_id),
            projectId: String(row.project_id),
            environment: String(row.environment),
            namespace: String(row.namespace),
          },
          subject: {
            type: String(row.subject_type),
            id: String(row.subject_id),
          },
          recordId: String(row.record_id),
          generation: Number(row.generation),
          deletedAt: String(row.deleted_at),
        }));
      return {
        sinceEventId: since,
        checkpoint: Math.max(maxEvent, since),
        markers,
      };
    });
  }

  async applyErasureJournal(
    journal: ErasureJournal,
  ): Promise<{ readonly applied: number; readonly checkpoint: number }> {
    assertValidErasureJournal(journal);
    return this.withTransaction(async (tx) => {
      let applied = 0;
      for (const marker of journal.markers) {
        const deletedAt = normalizeInstant(marker.deletedAt, "marker.deletedAt");
        const partition = await this.getOrCreatePartition(
          tx,
          marker.storeId,
          marker.scope,
          marker.subject,
          deletedAt,
        );
        const inserted = await tx.execute(
          `INSERT INTO erasures(event_id, partition_id, record_id, generation, deleted_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
          [marker.eventId, partition.partition_id, marker.recordId, marker.generation, deletedAt],
        );
        const head = await this.getHeadByRecordId(tx, partition.partition_id, marker.recordId);
        if (head) {
          await tx.execute(
            `DELETE FROM revisions
             WHERE partition_id = ? AND record_id = ? AND generation = ?`,
            [partition.partition_id, marker.recordId, marker.generation],
          );
          await tx.execute(
            `DELETE FROM cleanup
             WHERE partition_id = ? AND record_id = ? AND generation = ?`,
            [partition.partition_id, marker.recordId, marker.generation],
          );
          if (
            head.generation === marker.generation &&
            head.state === "active"
          ) {
            await tx.execute(
              `UPDATE heads SET state = 'forgotten', updated_at = ?
               WHERE partition_id = ? AND category = ? AND key = ?`,
              [deletedAt, partition.partition_id, head.category, head.key],
            );
          }
        }
        await this.afterGenerationPurged(tx, {
          partitionId: partition.partition_id,
          storeId: marker.storeId,
          recordId: marker.recordId,
          generation: marker.generation,
          now: deletedAt,
        });
        if (inserted.changes > 0) applied += 1;
      }
      await this.driver.syncErasureSequence?.(tx);
      return { applied, checkpoint: journal.checkpoint };
    });
  }

  async verifyRestore(journal: ErasureJournal): Promise<RestoreVerification> {
    const continuityProblems = validateErasureJournal(journal, { fullRestore: true });
    if (continuityProblems.length > 0) {
      return {
        verified: false,
        checkpoint: Number.isSafeInteger(journal?.checkpoint) ? journal.checkpoint : 0,
        markerCount: Array.isArray(journal?.markers) ? journal.markers.length : 0,
        appliedMarkers: 0,
        remainingValues: 0,
        problems: continuityProblems,
      };
    }
    return this.withTransaction(async (tx) => {
      const problems: string[] = [];
      let remainingValues = 0;
      let appliedMarkers = 0;
      const appliedRows = await tx.queryRows<{ event_id: number }>(
        "SELECT event_id FROM erasures",
      );
      const appliedIds = new Set(appliedRows.map((row) => Number(row.event_id)));
      for (const marker of journal.markers) {
        const partition = await this.findPartitionForStore(
          tx,
          marker.storeId,
          marker.scope,
          marker.subject,
        );
        if (!appliedIds.has(marker.eventId)) {
          problems.push(
            `erasure marker ${marker.eventId} for ${marker.recordId} is not applied`,
          );
        } else {
          appliedMarkers += 1;
        }
        if (!partition) continue;
        const remaining = await tx.queryRows<{ count: number }>(
          `SELECT COUNT(*) AS count FROM revisions
           WHERE partition_id = ? AND record_id = ? AND generation = ?`,
          [partition.partition_id, marker.recordId, marker.generation],
        );
        const count = Number(remaining[0]?.count ?? 0);
        remainingValues += count;
        if (count > 0) {
          problems.push(
            `erased value copies remain for ${marker.recordId} generation ${marker.generation}`,
          );
        }
        const active = await tx.queryRows<{ count: number }>(
          `SELECT COUNT(*) AS count FROM heads
           WHERE partition_id = ? AND record_id = ? AND generation = ? AND state = 'active'`,
          [partition.partition_id, marker.recordId, marker.generation],
        );
        if (Number(active[0]?.count ?? 0) > 0) {
          problems.push(
            `erased generation is still active for ${marker.recordId} generation ${marker.generation}`,
          );
        }
      }
      return {
        verified: problems.length === 0 && remainingValues === 0,
        checkpoint: journal.checkpoint,
        markerCount: journal.markers.length,
        appliedMarkers,
        remainingValues,
        problems,
      };
    });
  }
}
