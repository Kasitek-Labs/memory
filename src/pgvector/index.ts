import { createHash, randomBytes } from "node:crypto";
import {
  MemoryAuthorizationError,
  MemoryRetrievalError,
  MemoryValidationError,
} from "../contracts/errors.js";
import type {
  EmbeddingProvider,
  ScopedSemanticQueryRequest,
  SemanticCandidate,
  SemanticCandidateResult,
  SemanticMemoryStore,
  VectorIndexIdentity,
} from "../contracts/embeddings.js";
import type { FencedRecordChange, PurgedGenerationChange, StoredRevisionChange } from "../adapters/sql-store.js";
import type { SqlSession } from "../adapters/sql-driver.js";
import type { SearchableFieldPolicy } from "../contracts/store.js";
import type { MemoryRecord } from "../contracts/types.js";
import { validateErasureJournal, type ErasureJournal, type RestoreVerification } from "../restore/journal.js";
import { searchableStrings } from "../retrieval/text.js";
import { canonicalJson } from "../validation/canonical.js";
import { validateIsoInstant } from "../validation/validate.js";
import {
  createVectorIndexIdentity,
  validateEmbeddingCapabilities,
  validateEmbeddingValues,
  vectorIndexId,
} from "../retrieval/embedding-policy.js";
import { PostgresMemoryStore, type PostgresMemoryStoreOptions } from "../postgres/index.js";
import { runPostgresMigrations, validateSchemaName } from "../postgres/migrations.js";
import { PGVECTOR_MIGRATIONS } from "./migrations.js";

const JOB_KINDS = ["upsert", "delete"] as const;

export interface PgVectorMemoryStoreOptions extends PostgresMemoryStoreOptions {
  readonly indexLeaseMs?: number;
  readonly indexRetryDelayMs?: number;
}

export interface RegisterVectorIndexRequest {
  readonly provider: EmbeddingProvider;
  readonly fieldPolicyVersion: string;
  readonly searchableFields: SearchableFieldPolicy;
  readonly now?: string;
}

export interface VectorIndexRegistration {
  readonly indexId: string;
  readonly buildId: string;
  readonly created: boolean;
  readonly queued: number;
}

export interface RebuildVectorIndexRequest {
  readonly provider: EmbeddingProvider;
  readonly fieldPolicyVersion: string;
  readonly searchableFields?: SearchableFieldPolicy;
  readonly now?: string;
}

export interface RebuildVectorIndexResult {
  readonly indexId: string;
  readonly buildId: string;
  readonly queued: number;
}

export interface ProcessVectorIndexJobsRequest {
  readonly provider: EmbeddingProvider;
  readonly now?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ProcessVectorIndexJobsReport {
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
  readonly stale: number;
}

export interface ActivateVectorIndexRequest {
  readonly buildId: string;
  readonly now?: string;
}

export interface ActivateVectorIndexResult {
  readonly activated: boolean;
  readonly indexId: string;
  readonly buildId: string;
  readonly expectedEntries: number;
  readonly installedEntries: number;
  readonly missingEntries: number;
  readonly staleEntries: number;
  readonly pendingJobs: number;
  readonly problems: readonly string[];
}

export interface VectorIndexBuildStatus {
  readonly buildId: string;
  readonly indexId: string;
  readonly provider: string;
  readonly model: string;
  readonly modelVersion: string;
  readonly dimensions: number;
  readonly fieldPolicyVersion: string;
  readonly state: "building" | "active" | "retired";
  readonly createdAt: string;
  readonly activatedAt?: string;
  readonly updatedAt: string;
  readonly entryCount: number;
  readonly pendingJobs: number;
}

interface BuildRow extends Record<string, unknown> {
  build_id: string;
  index_id: string;
  provider: string;
  model: string;
  model_version: string;
  dimensions: number;
  field_policy_version: string;
  searchable_fields_json: string;
  state: "building" | "active" | "retired";
  created_at: string;
  activated_at: string | null;
  updated_at: string;
}

interface JobRow extends Record<string, unknown> {
  job_id: string;
  build_id: string;
  partition_id: number;
  record_id: string;
  generation: number;
  revision: number;
  kind: "upsert" | "delete";
  attempts: number;
  retry_at: string;
  lease_until: string | null;
  failure_code: string | null;
  created_at: string;
}

interface ClaimedJobRow extends Record<string, unknown> {
  job_id: string;
  build_id: string;
  partition_id: number;
  record_id: string;
  generation: number;
  revision: number;
  kind: "upsert" | "delete";
  attempts: number;
  retry_at: string;
  lease_until: string;
  failure_code: string | null;
  created_at: string;
  build_state: "building" | "active" | "retired";
  searchable_fields_json: string;
  dimensions: number;
}

interface VectorHeadRow extends Record<string, unknown> {
  partition_id: number;
  category: string;
  key: string;
  record_id: string;
  category_version: number;
  state: "active" | "forgotten" | "expired";
  generation: number;
  revision: number;
}

interface VectorRevisionRow extends Record<string, unknown> {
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

interface LiveHeadRow extends Record<string, unknown> {
  partition_id: number;
  record_id: string;
  generation: number;
  revision: number;
}

interface SemanticRow extends Record<string, unknown> {
  partition_id: number;
  store_id: string;
  tenant_id: string;
  project_id: string;
  environment: string;
  namespace: string;
  subject_type: string;
  subject_id: string;
  category: string;
  key: string;
  record_id: string;
  category_version: number;
  generation: number;
  revision: number;
  value_json: string;
  source_json: string;
  actor_json: string;
  recorded_at: string;
  valid_from: string;
  valid_to: string | null;
  expires_at: string;
  similarity: number | string;
}

function normalizeNow(value: string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  return new Date(Date.parse(validateIsoInstant(value, "now"))).toISOString();
}

function normalizeNonBlank(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new MemoryValidationError("Invalid vector index request", [
      `${label}: must be a non-blank string`,
    ]);
  }
  return value;
}

function validateSearchableFields(value: unknown): SearchableFieldPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MemoryValidationError("Invalid vector index request", [
      "searchableFields: must be an object",
    ]);
  }
  const result: Record<string, Record<string, readonly string[]>> = {};
  for (const [category, keys] of Object.entries(value as Record<string, unknown>)) {
    if (typeof keys !== "object" || keys === null || Array.isArray(keys)) {
      throw new MemoryValidationError("Invalid vector index request", [
        `searchableFields.${category}: must be an object`,
      ]);
    }
    const keyMap: Record<string, readonly string[]> = {};
    for (const [key, fields] of Object.entries(keys as Record<string, unknown>)) {
      if (
        !Array.isArray(fields) ||
        fields.some((field) => typeof field !== "string" || field.trim().length === 0)
      ) {
        throw new MemoryValidationError("Invalid vector index request", [
          `searchableFields.${category}.${key}: must be an array of non-blank field names`,
        ]);
      }
      keyMap[key] = [...(fields as string[])];
    }
    result[category] = keyMap;
  }
  return result;
}

function parseSearchableFields(json: string): SearchableFieldPolicy {
  return JSON.parse(json) as SearchableFieldPolicy;
}

function documentText(
  value: unknown,
  policy: SearchableFieldPolicy,
  category: string,
  key: string,
): string {
  const fields = policy[category]?.[key] ?? [];
  return searchableStrings(value, fields).join(" ").trim();
}

function formatVector(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

function jobIdFor(
  buildId: string,
  partitionId: number,
  recordId: string,
  generation: number,
  revision: number,
  kind: (typeof JOB_KINDS)[number],
): string {
  const digest = createHash("sha256")
    .update(canonicalJson([buildId, partitionId, recordId, generation, revision, kind]))
    .digest("hex");
  return `vjob_${digest.slice(0, 40)}`;
}

function failureCodeFor(error: unknown): string {
  if (error instanceof MemoryRetrievalError) return error.reason;
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return "timeout";
  }
  return "provider_error";
}

function normalizeIdentityForProvider(
  provider: EmbeddingProvider,
  fieldPolicyVersion: string,
): { readonly index: VectorIndexIdentity; readonly indexId: string } {
  validateEmbeddingCapabilities(provider.capabilities);
  const index = createVectorIndexIdentity(provider, fieldPolicyVersion);
  if (!provider.capabilities.supportsDocuments) {
    throw new MemoryRetrievalError(
      "unsupported_mode",
      "The configured embedding provider does not support document encoding",
      false,
    );
  }
  return { index, indexId: vectorIndexId(index) };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class PgVectorMemoryStore extends PostgresMemoryStore implements SemanticMemoryStore {
  private readonly indexLeaseMs: number;
  private readonly indexRetryDelayMs: number;

  constructor(options: PgVectorMemoryStoreOptions) {
    const indexLeaseMs = options.indexLeaseMs ?? 60_000;
    const indexRetryDelayMs = options.indexRetryDelayMs ?? 1_000;
    if (!Number.isFinite(indexLeaseMs) || indexLeaseMs <= 0) {
      throw new MemoryValidationError("Invalid pgvector store options", [
        "indexLeaseMs: must be a positive finite number",
      ]);
    }
    if (!Number.isFinite(indexRetryDelayMs) || indexRetryDelayMs <= 0) {
      throw new MemoryValidationError("Invalid pgvector store options", [
        "indexRetryDelayMs: must be a positive finite number",
      ]);
    }
    const extra = [
      ...new Set(["public", ...(options.searchPathExtraSchemas ?? [])]),
    ];
    super({ ...options, searchPathExtraSchemas: extra });
    this.indexLeaseMs = indexLeaseMs;
    this.indexRetryDelayMs = indexRetryDelayMs;
  }

  private async ensureVectorExtension(): Promise<string> {
    const client = await this.pool.connect();
    try {
      const installed = async (): Promise<string | undefined> => {
        const result = await client.query<{ schema: string }>(
          `SELECT n.nspname AS schema
           FROM pg_extension e
           JOIN pg_namespace n ON n.oid = e.extnamespace
           WHERE e.extname = 'vector'`,
        );
        return result.rows[0]?.schema;
      };
      let schema = await installed();
      if (!schema) {
        const available = await client.query(
          "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'",
        );
        if ((available.rowCount ?? 0) === 0) {
          throw new MemoryRetrievalError(
            "vector_extension_unavailable",
            "The pgvector extension is not available on this PostgreSQL server",
            false,
          );
        }
        try {
          await client.query("CREATE EXTENSION IF NOT EXISTS vector");
        } catch {
          schema = await installed();
          if (!schema) {
            throw new MemoryRetrievalError(
              "vector_extension_unavailable",
              "The pgvector extension could not be enabled; preinstall it or grant extension creation",
              false,
            );
          }
        }
        schema ??= await installed();
        if (!schema) {
          throw new MemoryRetrievalError(
            "vector_extension_unavailable",
            "The pgvector extension did not become available after creation",
            false,
          );
        }
      }
      validateSchemaName(schema);
      this.addSearchPathSchema(schema);
      return schema;
    } finally {
      client.release();
    }
  }

  protected override async runMigrations(): Promise<{ readonly applied: readonly string[] }> {
    const base = await super.runMigrations();
    const extensionSchema = await this.ensureVectorExtension();
    const vector = await runPostgresMigrations(this.pool, {
      schema: this.schema,
      migrations: PGVECTOR_MIGRATIONS,
      extraSchemas: [extensionSchema],
    });
    return { applied: [...base.applied, ...vector.applied] };
  }

  private async queueJob(
    tx: SqlSession,
    buildId: string,
    partitionId: number,
    recordId: string,
    generation: number,
    revision: number,
    kind: (typeof JOB_KINDS)[number],
    nowIso: string,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO vector_index_jobs(job_id, build_id, partition_id, record_id,
         generation, revision, kind, attempts, retry_at, lease_until, failure_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         attempts = 0, retry_at = excluded.retry_at, lease_until = NULL, failure_code = NULL`,
      [
        jobIdFor(buildId, partitionId, recordId, generation, revision, kind),
        buildId,
        partitionId,
        recordId,
        generation,
        revision,
        kind,
        nowIso,
        nowIso,
      ],
    );
  }

  private async deleteRevisionVectors(
    tx: SqlSession,
    buildId: string | undefined,
    partitionId: number,
    recordId: string,
    generation: number | undefined,
    revision: number | undefined,
  ): Promise<void> {
    const clauses = ["partition_id = ?", "record_id = ?"];
    const params: Array<string | number> = [partitionId, recordId];
    if (buildId !== undefined) {
      clauses.unshift("build_id = ?");
      params.unshift(buildId);
    }
    if (generation !== undefined) {
      clauses.push("generation = ?");
      params.push(generation);
    }
    if (revision !== undefined) {
      clauses.push("revision = ?");
      params.push(revision);
    }
    await tx.execute(`DELETE FROM vector_entries WHERE ${clauses.join(" AND ")}`, params);
  }

  protected override async afterRevisionStored(
    tx: SqlSession,
    change: StoredRevisionChange,
  ): Promise<void> {
    const builds = await tx.queryRows<{ build_id: string }>(
      "SELECT build_id FROM vector_indexes WHERE state IN ('active', 'building')",
    );
    for (const build of builds) {
      if (change.previous) {
        await this.deleteRevisionVectors(
          tx,
          build.build_id,
          change.partitionId,
          change.recordId,
          change.previous.generation,
          change.previous.revision,
        );
        await this.queueJob(
          tx,
          build.build_id,
          change.partitionId,
          change.recordId,
          change.previous.generation,
          change.previous.revision,
          "delete",
          change.now,
        );
      }
      await this.queueJob(
        tx,
        build.build_id,
        change.partitionId,
        change.recordId,
        change.generation,
        change.revision,
        "upsert",
        change.now,
      );
    }
  }

  protected override async afterRecordFenced(
    tx: SqlSession,
    change: FencedRecordChange,
  ): Promise<void> {
    const builds = await tx.queryRows<{ build_id: string }>(
      "SELECT build_id FROM vector_indexes WHERE state IN ('active', 'building')",
    );
    for (const build of builds) {
      await this.deleteRevisionVectors(
        tx,
        build.build_id,
        change.partitionId,
        change.recordId,
        change.generation,
        undefined,
      );
      await this.queueJob(
        tx,
        build.build_id,
        change.partitionId,
        change.recordId,
        change.generation,
        change.revision,
        "delete",
        change.now,
      );
    }
  }

  protected override async afterGenerationPurged(
    tx: SqlSession,
    change: PurgedGenerationChange,
  ): Promise<void> {
    await this.deleteRevisionVectors(
      tx,
      undefined,
      change.partitionId,
      change.recordId,
      change.generation,
      undefined,
    );
    await tx.execute(
      `DELETE FROM vector_index_jobs
       WHERE partition_id = ? AND record_id = ? AND generation = ?`,
      [change.partitionId, change.recordId, change.generation],
    );
  }

  private async liveHeadRows(
    tx: SqlSession,
    nowIso: string,
  ): Promise<LiveHeadRow[]> {
    return tx.queryRows<LiveHeadRow>(
      `SELECT h.partition_id, h.record_id, h.generation, h.revision
       FROM heads h
       JOIN revisions r
         ON r.partition_id = h.partition_id AND r.record_id = h.record_id
        AND r.generation = h.generation AND r.revision = h.revision
       JOIN partitions p ON p.partition_id = h.partition_id
       WHERE p.store_id = ? AND h.state = 'active'
         AND r.expires_at > ?
         AND (r.valid_to IS NULL OR r.valid_to > ?)
         AND NOT EXISTS (
           SELECT 1 FROM erasures er
           WHERE er.partition_id = h.partition_id
             AND er.record_id = h.record_id
             AND er.generation = h.generation
         )
       ORDER BY h.partition_id, h.record_id, h.generation, h.revision`,
      [this.storeId, nowIso, nowIso],
    );
  }

  async registerVectorIndex(
    request: RegisterVectorIndexRequest,
  ): Promise<VectorIndexRegistration> {
    const fieldPolicyVersion = normalizeNonBlank(
      request.fieldPolicyVersion,
      "fieldPolicyVersion",
    );
    const searchableFields = validateSearchableFields(request.searchableFields);
    const { indexId } = normalizeIdentityForProvider(request.provider, fieldPolicyVersion);
    const identity = createVectorIndexIdentity(request.provider, fieldPolicyVersion);
    const nowIso = normalizeNow(request.now);
    const fieldsJson = canonicalJson(searchableFields);
    return this.withTransaction(async (tx) => {
      const existing = await tx.queryRows<BuildRow>(
        "SELECT * FROM vector_indexes WHERE index_id = ? AND state = 'active'",
        [indexId],
      );
      if (existing[0]) {
        if (existing[0].searchable_fields_json !== fieldsJson) {
          throw new MemoryValidationError("Invalid vector index request", [
            "searchableFields: differ from the registered fieldPolicyVersion",
          ]);
        }
        return {
          indexId,
          buildId: existing[0].build_id,
          created: false,
          queued: 0,
        };
      }
      const buildId = `bld_${randomBytes(12).toString("hex")}`;
      await tx.execute(
        `INSERT INTO vector_indexes(build_id, index_id, provider, model, model_version,
           dimensions, field_policy_version, searchable_fields_json, state,
           created_at, activated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [
          buildId,
          indexId,
          identity.provider,
          identity.model,
          identity.modelVersion,
          identity.dimensions,
          identity.fieldPolicyVersion,
          fieldsJson,
          nowIso,
          nowIso,
          nowIso,
        ],
      );
      const rows = await this.liveHeadRows(tx, nowIso);
      for (const row of rows) {
        await this.queueJob(
          tx,
          buildId,
          Number(row.partition_id),
          String(row.record_id),
          Number(row.generation),
          Number(row.revision),
          "upsert",
          nowIso,
        );
      }
      return { indexId, buildId, created: true, queued: rows.length };
    });
  }

  async rebuildVectorIndex(
    request: RebuildVectorIndexRequest,
  ): Promise<RebuildVectorIndexResult> {
    const fieldPolicyVersion = normalizeNonBlank(
      request.fieldPolicyVersion,
      "fieldPolicyVersion",
    );
    const { indexId } = normalizeIdentityForProvider(request.provider, fieldPolicyVersion);
    const identity = createVectorIndexIdentity(request.provider, fieldPolicyVersion);
    const nowIso = normalizeNow(request.now);
    return this.withTransaction(async (tx) => {
      let searchableFields: SearchableFieldPolicy | undefined =
        request.searchableFields !== undefined
          ? validateSearchableFields(request.searchableFields)
          : undefined;
      if (!searchableFields) {
        const previous = await tx.queryRows<BuildRow>(
          `SELECT * FROM vector_indexes
           WHERE index_id = ? AND state IN ('active', 'building')
           ORDER BY created_at DESC LIMIT 1`,
          [indexId],
        );
        if (!previous[0]) {
          throw new MemoryValidationError("Invalid vector index request", [
            "searchableFields: required when no build exists for the index identity",
          ]);
        }
        searchableFields = parseSearchableFields(previous[0].searchable_fields_json);
      }
      await tx.execute(
        "DELETE FROM vector_indexes WHERE index_id = ? AND state = 'building'",
        [indexId],
      );
      const buildId = `bld_${randomBytes(12).toString("hex")}`;
      await tx.execute(
        `INSERT INTO vector_indexes(build_id, index_id, provider, model, model_version,
           dimensions, field_policy_version, searchable_fields_json, state,
           created_at, activated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'building', ?, NULL, ?)`,
        [
          buildId,
          indexId,
          identity.provider,
          identity.model,
          identity.modelVersion,
          identity.dimensions,
          identity.fieldPolicyVersion,
          canonicalJson(searchableFields),
          nowIso,
          nowIso,
        ],
      );
      const rows = await this.liveHeadRows(tx, nowIso);
      for (const row of rows) {
        await this.queueJob(
          tx,
          buildId,
          Number(row.partition_id),
          String(row.record_id),
          Number(row.generation),
          Number(row.revision),
          "upsert",
          nowIso,
        );
      }
      return { indexId, buildId, queued: rows.length };
    });
  }

  private async claimJobs(
    provider: EmbeddingProvider,
    nowIso: string,
    limit: number,
  ): Promise<ClaimedJobRow[]> {
    const capabilities = validateEmbeddingCapabilities(provider.capabilities);
    const leaseUntil = new Date(Date.parse(nowIso) + this.indexLeaseMs).toISOString();
    return this.withTransaction(async (tx) => {
      const jobs = await tx.queryRows<ClaimedJobRow>(
        `SELECT j.*, vi.state AS build_state,
                vi.searchable_fields_json, vi.dimensions
         FROM vector_index_jobs j
         JOIN vector_indexes vi ON vi.build_id = j.build_id
         WHERE vi.state IN ('active', 'building')
           AND vi.provider = ? AND vi.model = ? AND vi.model_version = ?
           AND vi.dimensions = ?
           AND j.retry_at <= ?
           AND (j.lease_until IS NULL OR j.lease_until <= ?)
         ORDER BY j.created_at, j.job_id
         LIMIT ? FOR UPDATE OF j SKIP LOCKED`,
        [
          capabilities.provider,
          capabilities.model,
          capabilities.modelVersion,
          capabilities.dimensions,
          nowIso,
          nowIso,
          limit,
        ],
      );
      for (const job of jobs) {
        await tx.execute(
          "UPDATE vector_index_jobs SET lease_until = ? WHERE job_id = ?",
          [leaseUntil, job.job_id],
        );
      }
      return jobs.map((job) => ({ ...job, lease_until: leaseUntil }) as ClaimedJobRow);
    });
  }

  private async failJob(
    job: ClaimedJobRow,
    nowIso: string,
    error: unknown,
  ): Promise<void> {
    const attempts = Number(job.attempts) + 1;
    const delay = Math.min(3_600_000, this.indexRetryDelayMs * attempts);
    const retryAt = new Date(Date.parse(nowIso) + delay).toISOString();
    await this.withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE vector_index_jobs
         SET attempts = ?, retry_at = ?, lease_until = NULL, failure_code = ?
         WHERE job_id = ? AND lease_until = ?`,
        [attempts, retryAt, failureCodeFor(error), job.job_id, job.lease_until],
      );
    });
  }

  private async discardStaleJob(job: ClaimedJobRow): Promise<void> {
    await this.withTransaction(async (tx) => {
      await this.deleteRevisionVectors(
        tx,
        job.build_id,
        Number(job.partition_id),
        String(job.record_id),
        Number(job.generation),
        Number(job.revision),
      );
      await tx.execute("DELETE FROM vector_index_jobs WHERE job_id = ?", [job.job_id]);
    });
  }

  private async eligibleDocumentForJob(
    job: ClaimedJobRow,
    nowIso: string,
  ): Promise<
    | { readonly status: "stale" }
    | { readonly status: "empty" }
    | { readonly status: "ready"; readonly text: string }
  > {
    return this.withTransaction(async (tx) => {
      const build = await tx.queryRows<BuildRow>(
        "SELECT * FROM vector_indexes WHERE build_id = ?",
        [job.build_id],
      );
      if (!build[0] || (build[0].state !== "active" && build[0].state !== "building")) {
        return { status: "stale" };
      }
      const heads = await tx.queryRows<VectorHeadRow>(
        "SELECT * FROM heads WHERE partition_id = ? AND record_id = ?",
        [Number(job.partition_id), String(job.record_id)],
      );
      const head = heads[0];
      if (
        !head ||
        head.state !== "active" ||
        Number(head.generation) !== Number(job.generation) ||
        Number(head.revision) !== Number(job.revision)
      ) {
        return { status: "stale" };
      }
      const revisions = await tx.queryRows<VectorRevisionRow>(
        `SELECT * FROM revisions
         WHERE partition_id = ? AND record_id = ? AND generation = ? AND revision = ?`,
        [
          Number(job.partition_id),
          String(job.record_id),
          Number(job.generation),
          Number(job.revision),
        ],
      );
      const revision = revisions[0];
      if (
        !revision ||
        revision.expires_at <= nowIso ||
        (revision.valid_to !== null && revision.valid_to <= nowIso)
      ) {
        return { status: "stale" };
      }
      const erased = await tx.queryRows<{ count: number }>(
        `SELECT COUNT(*) AS count FROM erasures
         WHERE partition_id = ? AND record_id = ? AND generation = ?`,
        [Number(job.partition_id), String(job.record_id), Number(job.generation)],
      );
      if (Number(erased[0]?.count ?? 0) > 0) return { status: "stale" };
      const policy = parseSearchableFields(build[0].searchable_fields_json);
      const text = documentText(
        JSON.parse(revision.value_json),
        policy,
        head.category,
        head.key,
      );
      if (text.length === 0) return { status: "empty" };
      return { status: "ready", text };
    });
  }

  private async installVectorConditionally(
    job: ClaimedJobRow,
    vector: readonly number[],
    nowIso: string,
  ): Promise<"installed" | "stale"> {
    return this.withTransaction(async (tx) => {
      const builds = await tx.queryRows<{ state: string }>(
        "SELECT state FROM vector_indexes WHERE build_id = ?",
        [job.build_id],
      );
      if (!builds[0] || (builds[0].state !== "active" && builds[0].state !== "building")) {
        return "stale";
      }
      const heads = await tx.queryRows<VectorHeadRow>(
        `SELECT * FROM heads
         WHERE partition_id = ? AND record_id = ?
         FOR UPDATE`,
        [Number(job.partition_id), String(job.record_id)],
      );
      const head = heads[0];
      if (
        !head ||
        head.state !== "active" ||
        Number(head.generation) !== Number(job.generation) ||
        Number(head.revision) !== Number(job.revision)
      ) {
        return "stale";
      }
      const revisions = await tx.queryRows<VectorRevisionRow>(
        `SELECT * FROM revisions
         WHERE partition_id = ? AND record_id = ? AND generation = ? AND revision = ?`,
        [
          Number(job.partition_id),
          String(job.record_id),
          Number(job.generation),
          Number(job.revision),
        ],
      );
      const revision = revisions[0];
      if (
        !revision ||
        revision.expires_at <= nowIso ||
        (revision.valid_to !== null && revision.valid_to <= nowIso)
      ) {
        return "stale";
      }
      const erased = await tx.queryRows<{ count: number }>(
        `SELECT COUNT(*) AS count FROM erasures
         WHERE partition_id = ? AND record_id = ? AND generation = ?`,
        [Number(job.partition_id), String(job.record_id), Number(job.generation)],
      );
      if (Number(erased[0]?.count ?? 0) > 0) return "stale";

      await tx.execute(
        `DELETE FROM vector_entries
         WHERE build_id = ? AND partition_id = ? AND record_id = ?
           AND NOT (generation = ? AND revision = ?)`,
        [
          job.build_id,
          Number(job.partition_id),
          String(job.record_id),
          Number(job.generation),
          Number(job.revision),
        ],
      );
      await tx.execute(
        `INSERT INTO vector_entries(build_id, partition_id, record_id, generation,
           revision, embedding, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?::vector, ?, ?)
         ON CONFLICT (build_id, partition_id, record_id, generation, revision)
         DO UPDATE SET embedding = EXCLUDED.embedding, updated_at = EXCLUDED.updated_at`,
        [
          job.build_id,
          Number(job.partition_id),
          String(job.record_id),
          Number(job.generation),
          Number(job.revision),
          formatVector(vector),
          nowIso,
          nowIso,
        ],
      );
      await tx.execute("DELETE FROM vector_index_jobs WHERE job_id = ?", [job.job_id]);
      return "installed";
    });
  }

  async processVectorIndexJobs(
    request: ProcessVectorIndexJobsRequest,
  ): Promise<ProcessVectorIndexJobsReport> {
    validateEmbeddingCapabilities(request.provider.capabilities);
    const nowIso = normalizeNow(request.now);
    const limit = request.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new MemoryValidationError("Invalid vector index job request", [
        "limit: must be a positive integer",
      ]);
    }
    if (request.signal?.aborted) {
      throw new MemoryRetrievalError("aborted", "Index job processing aborted", false);
    }
    const jobs = await this.claimJobs(request.provider, nowIso, limit);
    let completed = 0;
    let failed = 0;
    let stale = 0;
    for (const job of jobs) {
      if (request.signal?.aborted) break;
      if (job.kind === "delete") {
        await this.withTransaction(async (tx) => {
          const builds = await tx.queryRows<{ state: string }>(
            "SELECT state FROM vector_indexes WHERE build_id = ?",
            [job.build_id],
          );
          if (!builds[0]) return;
          await tx.execute(
            `DELETE FROM vector_entries
             WHERE build_id = ? AND partition_id = ? AND record_id = ?
               AND generation = ? AND revision <= ?`,
            [
              job.build_id,
              Number(job.partition_id),
              String(job.record_id),
              Number(job.generation),
              Number(job.revision),
            ],
          );
          await tx.execute("DELETE FROM vector_index_jobs WHERE job_id = ?", [job.job_id]);
        });
        completed += 1;
        continue;
      }
      const document = await this.eligibleDocumentForJob(job, nowIso);
      if (document.status === "stale") {
        await this.discardStaleJob(job);
        stale += 1;
        continue;
      }
      if (document.status === "empty") {
        await this.withTransaction(async (tx) => {
          await this.deleteRevisionVectors(
            tx,
            job.build_id,
            Number(job.partition_id),
            String(job.record_id),
            Number(job.generation),
            Number(job.revision),
          );
          await tx.execute("DELETE FROM vector_index_jobs WHERE job_id = ?", [job.job_id]);
        });
        completed += 1;
        continue;
      }
      let vector;
      try {
        if (request.signal?.aborted) {
          throw new MemoryRetrievalError("aborted", "Index job processing aborted", false);
        }
        const encoded = await request.provider.encodeDocuments([document.text], {
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        if (!Array.isArray(encoded) || encoded.length !== 1) {
          throw new MemoryRetrievalError(
            "malformed_vector",
            "Embedding provider returned the wrong number of document vectors",
            false,
          );
        }
        vector = validateEmbeddingValues(
          (encoded[0] as { values?: unknown } | undefined)?.values,
          Number(job.dimensions),
          "document embedding",
        );
      } catch (error) {
        await this.failJob(job, nowIso, error);
        failed += 1;
        continue;
      }
      const outcome = await this.installVectorConditionally(job, vector.values, nowIso);
      if (outcome === "stale") {
        await this.discardStaleJob(job);
        stale += 1;
      } else {
        completed += 1;
      }
    }
    return { processed: jobs.length, completed, failed, stale };
  }

  async activateVectorIndex(
    request: ActivateVectorIndexRequest,
  ): Promise<ActivateVectorIndexResult> {
    const buildId = normalizeNonBlank(request.buildId, "buildId");
    const nowIso = normalizeNow(request.now);
    return this.withTransaction(async (tx) => {
      const builds = await tx.queryRows<BuildRow>(
        "SELECT * FROM vector_indexes WHERE build_id = ?",
        [buildId],
      );
      const build = builds[0];
      if (!build) {
        throw new MemoryValidationError("Unknown vector index build", [
          `buildId: no build "${buildId}"`,
        ]);
      }
      const activeRows = await tx.queryRows<BuildRow>(
        "SELECT * FROM vector_indexes WHERE index_id = ? AND state = 'active'",
        [build.index_id],
      );
      const active = activeRows[0];
      const liveRows = await this.liveHeadRows(tx, nowIso);
      const policy = parseSearchableFields(build.searchable_fields_json);
      const expected = new Set<string>();
      for (const row of liveRows) {
        const heads = await tx.queryRows<VectorHeadRow>(
          "SELECT * FROM heads WHERE partition_id = ? AND record_id = ?",
          [Number(row.partition_id), String(row.record_id)],
        );
        const head = heads[0];
        if (!head) continue;
        const revisions = await tx.queryRows<VectorRevisionRow>(
          `SELECT * FROM revisions
           WHERE partition_id = ? AND record_id = ? AND generation = ? AND revision = ?`,
          [
            Number(row.partition_id),
            String(row.record_id),
            Number(row.generation),
            Number(row.revision),
          ],
        );
        const revision = revisions[0];
        if (!revision) continue;
        const text = documentText(
          JSON.parse(revision.value_json),
          policy,
          head.category,
          head.key,
        );
        if (text.length === 0) continue;
        expected.add(
          `${Number(row.partition_id)}|${String(row.record_id)}|${Number(row.generation)}|${Number(row.revision)}`,
        );
      }
      const installedRows = await tx.queryRows<LiveHeadRow>(
        `SELECT partition_id, record_id, generation, revision
         FROM vector_entries WHERE build_id = ?`,
        [buildId],
      );
      const installed = new Set(
        installedRows.map(
          (row) =>
            `${Number(row.partition_id)}|${String(row.record_id)}|${Number(row.generation)}|${Number(row.revision)}`,
        ),
      );
      let missingEntries = 0;
      for (const key of expected) if (!installed.has(key)) missingEntries += 1;
      let staleEntries = 0;
      for (const key of installed) if (!expected.has(key)) staleEntries += 1;
      const pendingRows = await tx.queryRows<{ count: number }>(
        "SELECT COUNT(*) AS count FROM vector_index_jobs WHERE build_id = ?",
        [buildId],
      );
      const pendingJobs = Number(pendingRows[0]?.count ?? 0);
      const problems: string[] = [];
      if (build.state === "retired") problems.push("vector index build is retired");
      if (missingEntries > 0) problems.push(`${missingEntries} expected vector entries are missing`);
      if (staleEntries > 0) problems.push(`${staleEntries} stale vector entries are installed`);
      if (pendingJobs > 0) problems.push(`${pendingJobs} index jobs are still pending`);
      if (build.state === "active" && problems.length === 0) {
        return {
          activated: true,
          indexId: build.index_id,
          buildId,
          expectedEntries: expected.size,
          installedEntries: installed.size,
          missingEntries,
          staleEntries,
          pendingJobs,
          problems,
        };
      }
      if (problems.length > 0) {
        return {
          activated: false,
          indexId: build.index_id,
          buildId,
          expectedEntries: expected.size,
          installedEntries: installed.size,
          missingEntries,
          staleEntries,
          pendingJobs,
          problems,
        };
      }
      if (active && active.build_id !== buildId) {
        await tx.execute(
          `UPDATE vector_indexes SET state = 'retired', updated_at = ?
           WHERE build_id = ?`,
          [nowIso, active.build_id],
        );
        await tx.execute("DELETE FROM vector_entries WHERE build_id = ?", [active.build_id]);
        await tx.execute("DELETE FROM vector_index_jobs WHERE build_id = ?", [active.build_id]);
      }
      await tx.execute(
        `UPDATE vector_indexes
         SET state = 'active', activated_at = ?, updated_at = ?
         WHERE build_id = ?`,
        [nowIso, nowIso, buildId],
      );
      return {
        activated: true,
        indexId: build.index_id,
        buildId,
        expectedEntries: expected.size,
        installedEntries: installed.size,
        missingEntries,
        staleEntries,
        pendingJobs,
        problems,
      };
    });
  }

  async listVectorIndexBuilds(filter: { readonly indexId?: string } = {}): Promise<
    readonly VectorIndexBuildStatus[]
  > {
    return this.withTransaction(async (tx) => {
      const rows = await tx.queryRows<
        BuildRow & { entry_count: number | string; pending_jobs: number | string }
      >(
        `SELECT vi.*,
                (SELECT COUNT(*) FROM vector_entries ve WHERE ve.build_id = vi.build_id) AS entry_count,
                (SELECT COUNT(*) FROM vector_index_jobs vj WHERE vj.build_id = vi.build_id) AS pending_jobs
         FROM vector_indexes vi
         ${filter.indexId !== undefined ? "WHERE vi.index_id = ?" : ""}
         ORDER BY vi.created_at, vi.build_id`,
        filter.indexId !== undefined ? [filter.indexId] : [],
      );
      return rows.map((row) => ({
        buildId: row.build_id,
        indexId: row.index_id,
        provider: row.provider,
        model: row.model,
        modelVersion: row.model_version,
        dimensions: Number(row.dimensions),
        fieldPolicyVersion: row.field_policy_version,
        state: row.state,
        createdAt: row.created_at,
        ...(row.activated_at !== null ? { activatedAt: row.activated_at } : {}),
        updatedAt: row.updated_at,
        entryCount: Number(row.entry_count),
        pendingJobs: Number(row.pending_jobs),
      }));
    });
  }

  async querySemanticCandidates(
    request: ScopedSemanticQueryRequest,
  ): Promise<SemanticCandidateResult> {
    if (request.authorized.operation !== "recall") {
      throw new MemoryAuthorizationError("denied");
    }
    const nowIso = normalizeNow(request.now);
    const indexId = vectorIndexId(request.index);
    const queryVector = validateEmbeddingValues(
      request.queryVector,
      request.index.dimensions,
      "query vector",
    );
    if (!Number.isSafeInteger(request.limit) || request.limit < 1) {
      throw new MemoryValidationError("Invalid semantic query", [
        "limit: must be a positive integer",
      ]);
    }
    if (
      typeof request.minSimilarity !== "number" ||
      !Number.isFinite(request.minSimilarity) ||
      request.minSimilarity < -1 ||
      request.minSimilarity > 1
    ) {
      throw new MemoryValidationError("Invalid semantic query", [
        "minSimilarity: must be a finite number between -1 and 1",
      ]);
    }
    const grants: Array<{ categoryId: string; version: number }> = [];
    const seenGrants = new Set<string>();
    for (const grant of request.authorized.categories) {
      const key = `${grant.categoryId}@${grant.version}`;
      if (seenGrants.has(key)) continue;
      seenGrants.add(key);
      grants.push({ categoryId: grant.categoryId, version: grant.version });
    }
    if (grants.length === 0) return { candidates: [], truncated: false };

    return this.withTransaction(async (tx) => {
      const builds = await tx.queryRows<{ build_id: string }>(
        "SELECT build_id FROM vector_indexes WHERE index_id = ? AND state = 'active'",
        [indexId],
      );
      if (!builds[0]) {
        throw new MemoryRetrievalError(
          "index_unavailable",
          "No active vector index build matches the requested identity",
          false,
        );
      }
      const buildId = builds[0].build_id;
      const vectorLiteral = formatVector(queryVector.values);
      const categoryClause = grants
        .map(() => "(h.category = ? AND r.category_version = ?)")
        .join(" OR ");
      const categoryParams: Array<string | number> = [];
      for (const grant of grants) {
        categoryParams.push(grant.categoryId, grant.version);
      }
      const scope = request.authorized.scope;
      const subject = request.authorized.subject;
      const rows = await tx.queryRows<SemanticRow>(
        `WITH scoped AS MATERIALIZED (
           SELECT e.partition_id, e.record_id, e.generation, e.revision, e.embedding
           FROM vector_entries e
           WHERE e.build_id = ?
         )
         SELECT p.partition_id, p.store_id, p.tenant_id, p.project_id, p.environment,
                p.namespace, p.subject_type, p.subject_id,
                h.category, h.key, h.record_id, h.category_version, h.generation, h.revision,
                r.value_json, r.source_json, r.actor_json, r.recorded_at,
                r.valid_from, r.valid_to, r.expires_at,
                1 - (s.embedding <=> ?::vector) AS similarity
         FROM scoped s
         JOIN partitions p ON p.partition_id = s.partition_id
         JOIN heads h
           ON h.partition_id = s.partition_id AND h.record_id = s.record_id
          AND h.generation = s.generation AND h.revision = s.revision
          AND h.state = 'active'
         JOIN revisions r
           ON r.partition_id = h.partition_id AND r.record_id = h.record_id
          AND r.generation = h.generation AND r.revision = h.revision
         WHERE p.store_id = ?
           AND p.tenant_id = ? AND p.project_id = ? AND p.environment = ? AND p.namespace = ?
           AND p.subject_type = ? AND p.subject_id = ?
           AND r.expires_at > ?
           AND (r.valid_to IS NULL OR r.valid_to > ?)
           AND NOT EXISTS (
             SELECT 1 FROM erasures er
             WHERE er.partition_id = s.partition_id
               AND er.record_id = s.record_id
               AND er.generation = s.generation
           )
           AND (${categoryClause})
           AND 1 - (s.embedding <=> ?::vector) >= ?
         ORDER BY similarity DESC, r.recorded_at DESC, s.record_id ASC
         LIMIT ?`,
        [
          buildId,
          vectorLiteral,
          this.storeId,
          scope.tenantId,
          scope.projectId,
          scope.environment,
          scope.namespace,
          subject.type,
          subject.id,
          nowIso,
          nowIso,
          ...categoryParams,
          vectorLiteral,
          request.minSimilarity,
          request.limit + 1,
        ],
      );
      const candidates: SemanticCandidate[] = [];
      for (const row of rows.slice(0, request.limit)) {
        const similarity = Number(row.similarity);
        if (!Number.isFinite(similarity)) continue;
        const record: MemoryRecord = {
          id: String(row.record_id),
          scope: {
            tenantId: String(row.tenant_id),
            projectId: String(row.project_id),
            environment: String(row.environment),
            namespace: String(row.namespace),
          },
          subject: { type: String(row.subject_type), id: String(row.subject_id) },
          category: String(row.category),
          categoryVersion: Number(row.category_version),
          key: String(row.key),
          generation: Number(row.generation),
          revision: Number(row.revision),
          value: JSON.parse(String(row.value_json)) as unknown,
          source: JSON.parse(String(row.source_json)) as MemoryRecord["source"],
          actor: JSON.parse(String(row.actor_json)) as MemoryRecord["actor"],
          recordedAt: String(row.recorded_at),
          validFrom: String(row.valid_from),
          ...(row.valid_to !== null ? { validTo: String(row.valid_to) } : {}),
          expiresAt: String(row.expires_at),
        };
        candidates.push({ record, similarity });
      }
      candidates.sort((left, right) => {
        if (left.similarity !== right.similarity) return right.similarity - left.similarity;
        const leftTime = Date.parse(left.record.recordedAt);
        const rightTime = Date.parse(right.record.recordedAt);
        if (leftTime !== rightTime) return rightTime - leftTime;
        return compareText(left.record.id, right.record.id);
      });
      return { candidates, truncated: rows.length > request.limit };
    });
  }

  override async verifyRestore(journal: ErasureJournal): Promise<RestoreVerification> {
    const base = await super.verifyRestore(journal);
    if (validateErasureJournal(journal, { fullRestore: true }).length > 0) return base;
    return this.withTransaction(async (tx) => {
      const problems = [...base.problems];
      let remainingVectors = 0;
      for (const marker of journal.markers) {
        const partitions = await tx.queryRows<{ partition_id: number }>(
          `SELECT partition_id FROM partitions
           WHERE store_id = ? AND tenant_id = ? AND project_id = ? AND environment = ?
             AND namespace = ? AND subject_type = ? AND subject_id = ?`,
          [
            marker.storeId,
            marker.scope.tenantId,
            marker.scope.projectId,
            marker.scope.environment,
            marker.scope.namespace,
            marker.subject.type,
            marker.subject.id,
          ],
        );
        const partition = partitions[0];
        if (!partition) continue;
        const remaining = await tx.queryRows<{ count: number }>(
          `SELECT COUNT(*) AS count FROM vector_entries
           WHERE partition_id = ? AND record_id = ? AND generation = ?`,
          [Number(partition.partition_id), marker.recordId, marker.generation],
        );
        const count = Number(remaining[0]?.count ?? 0);
        remainingVectors += count;
        if (count > 0) {
          problems.push(
            `erased vector entries remain for ${marker.recordId} generation ${marker.generation}`,
          );
        }
      }
      return {
        verified: base.verified && remainingVectors === 0 && problems.length === 0,
        checkpoint: base.checkpoint,
        markerCount: base.markerCount,
        appliedMarkers: base.appliedMarkers,
        remainingValues: base.remainingValues,
        remainingVectors,
        problems,
      };
    });
  }
}

export function createPgVectorMemoryStore(
  options: PgVectorMemoryStoreOptions,
): PgVectorMemoryStore {
  return new PgVectorMemoryStore(options);
}

export { PGVECTOR_MIGRATIONS } from "./migrations.js";
