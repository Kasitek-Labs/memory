import type { AuthorizedCategoryGrant, MemoryCategoryDefinition } from "../contracts/categories.js";
import {
  MemoryAuthorizationError,
  MemoryError,
  MemoryNotFoundError,
  MemoryRetrievalError,
  MemoryStoreUnavailableError,
  MemoryValidationError,
} from "../contracts/errors.js";
import type {
  DegradedRetrievalCode,
  DegradedRetrievalReason,
  EmbeddingProvider,
  RetrievalBinding,
  RetrievalMode,
  SemanticCandidate,
  SemanticCandidateResult,
  SemanticMemoryStore,
  VectorIndexIdentity,
} from "../contracts/embeddings.js";
import type { AuthorizationRequest, AuthorizedScope, MemoryAuthorizer, MemoryStore } from "../contracts/store.js";
import type {
  BoundMemory,
  DeletionReceipt,
  ListQuery,
  ListResult,
  MemoryClock,
  MemoryOperation,
  MemoryReceipt,
  MemoryRecord,
  MemoryTarget,
  MemoryVersion,
  RecallItem,
  RecallKeyTarget,
  RecallPage,
  RecallQuery,
  Scope,
  SourceRef,
  SubjectRef,
  TokenEstimator,
  VerifiedMemoryIdentity,
  VisibleRecord,
} from "../contracts/types.js";
import type { MemoryCategoryRegistry } from "../categories/registry.js";
import { canonicalJson, isPlainRecord, jsonClone } from "../validation/canonical.js";
import {
  validateIsoInstant,
  validateOperationId,
  validatePositiveNumber,
  validateRecordId,
  validateScope,
  validateActorRef,
  validateSourceRef,
  validateSubjectRef,
  validateVersion,
  validateVerifiedIdentity,
} from "../validation/validate.js";
import { rankAndPack, type RankingCategoryBudget } from "../retrieval/ranking.js";
import {
  assertProviderMatchesIndex,
  createVectorIndexIdentity,
  validateEmbeddingCapabilities,
  validateEmbeddingValues,
} from "../retrieval/embedding-policy.js";

const MAX_RECALL_CANDIDATES = 200;

export interface MemoryClientLimits {
  readonly maxEntries?: number;
  readonly maxTokens?: number;
  readonly candidateWindow?: number;
}

export interface MemoryClientOptions {
  readonly store: MemoryStore;
  readonly clock: MemoryClock;
  readonly categories: MemoryCategoryRegistry;
  readonly authorizer: MemoryAuthorizer;
  readonly identity: VerifiedMemoryIdentity;
  readonly tokenEstimator?: TokenEstimator;
  readonly limits?: MemoryClientLimits;
  /** Optional host-owned retrieval binding. Required only for semantic or hybrid text recall. */
  readonly retrieval?: RetrievalBinding;
}

interface NormalizedRetrievalBinding {
  readonly provider: EmbeddingProvider;
  readonly index: VectorIndexIdentity;
  readonly allowRemoteQueryText: boolean;
  readonly timeoutMs?: number;
  readonly minSimilarity: number;
  readonly fallback: "none" | "lexical";
}

const VALID_RETRIEVAL_MODES: readonly RetrievalMode[] = [
  "exact",
  "lexical",
  "semantic",
  "hybrid",
];

function isSemanticStore(store: MemoryStore): store is SemanticMemoryStore {
  return (
    typeof (store as unknown as { querySemanticCandidates?: unknown }).querySemanticCandidates ===
    "function"
  );
}

function normalizeRetrievalBinding(raw: unknown): NormalizedRetrievalBinding {
  if (!isPlainRecord(raw)) {
    throw new MemoryValidationError("Invalid retrieval binding", ["retrieval: must be an object"]);
  }
  for (const key of Object.keys(raw)) {
    if (
      ![
        "provider",
        "fieldPolicyVersion",
        "index",
        "allowRemoteQueryText",
        "timeoutMs",
        "minSimilarity",
        "fallback",
      ].includes(key)
    ) {
      throw new MemoryValidationError("Invalid retrieval binding", [
        `retrieval.${key}: unknown field`,
      ]);
    }
  }
  if (!isPlainRecord(raw.provider)) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.provider: must be an embedding provider",
    ]);
  }
  const provider = raw.provider as unknown as EmbeddingProvider;
  if (
    typeof provider.encodeQuery !== "function" ||
    typeof provider.encodeDocuments !== "function" ||
    !isNonBlank(provider.id)
  ) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.provider: must expose id, encodeQuery and encodeDocuments",
    ]);
  }
  try {
    validateEmbeddingCapabilities(provider.capabilities);
  } catch (error) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      `retrieval.provider.capabilities: ${error instanceof Error ? error.message : "invalid"}`,
    ]);
  }
  if (!isNonBlank(raw.fieldPolicyVersion)) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.fieldPolicyVersion: must be a non-blank string",
    ]);
  }
  if (raw.allowRemoteQueryText !== undefined && typeof raw.allowRemoteQueryText !== "boolean") {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.allowRemoteQueryText: must be a boolean",
    ]);
  }
  if (
    raw.timeoutMs !== undefined &&
    (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0)
  ) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.timeoutMs: must be a positive finite number",
    ]);
  }
  if (
    raw.minSimilarity !== undefined &&
    (typeof raw.minSimilarity !== "number" ||
      !Number.isFinite(raw.minSimilarity) ||
      raw.minSimilarity < -1 ||
      raw.minSimilarity > 1)
  ) {
    throw new MemoryValidationError("Invalid retrieval binding", [
      "retrieval.minSimilarity: must be a finite number between -1 and 1",
    ]);
  }
  if (raw.fallback !== undefined && raw.fallback !== "none" && raw.fallback !== "lexical") {
    throw new MemoryValidationError("Invalid retrieval binding", [
      'retrieval.fallback: must be "none" or "lexical"',
    ]);
  }
  const index = createVectorIndexIdentity(provider, raw.fieldPolicyVersion);
  if (raw.index !== undefined) {
    if (!isPlainRecord(raw.index)) {
      throw new MemoryValidationError("Invalid retrieval binding", [
        "retrieval.index: must be an object",
      ]);
    }
    const explicitIndex = raw.index as unknown as VectorIndexIdentity;
    assertProviderMatchesIndex(provider, explicitIndex);
    if (explicitIndex.fieldPolicyVersion !== raw.fieldPolicyVersion) {
      throw new MemoryRetrievalError(
        "identity_mismatch",
        "Retrieval binding index fieldPolicyVersion does not match binding policy",
      );
    }
  }
  return {
    provider,
    index,
    allowRemoteQueryText: raw.allowRemoteQueryText === true,
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs as number } : {}),
    minSimilarity: raw.minSimilarity !== undefined ? (raw.minSimilarity as number) : 0.35,
    fallback: raw.fallback === "lexical" ? "lexical" : "none",
  };
}

/**
 * Runs an embedding call with cooperative cancellation plus an optional
 * client-enforced timeout. The race guarantees a hung provider cannot block
 * recall forever even if it ignores the signal.
 */
function runRetrievalCall<T>(
  label: string,
  invocation: (signal: AbortSignal | undefined) => Promise<T>,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<T> {
  if (options.signal?.aborted) {
    return Promise.reject(new MemoryRetrievalError("aborted", `${label} aborted`, false));
  }
  if (options.timeoutMs === undefined && options.signal === undefined) {
    return invocation(undefined).catch((error: unknown) => {
      throw mapRetrievalCallError(label, error);
    });
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finishReject = (error: MemoryRetrievalError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      reject(error);
    };
    const onAbort = (): void => {
      finishReject(new MemoryRetrievalError("aborted", `${label} aborted`, false));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        finishReject(new MemoryRetrievalError("timeout", `${label} timed out`));
      }, options.timeoutMs);
      // Do not keep a process alive only because of a retrieval timeout.
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref(): void }).unref();
      }
    }
    Promise.resolve()
      .then(() => invocation(controller.signal))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (options.signal?.aborted) {
            reject(new MemoryRetrievalError("aborted", `${label} aborted`, false));
            return;
          }
          reject(mapRetrievalCallError(label, error));
        },
      );
  });
}

function mapRetrievalCallError(label: string, error: unknown): MemoryRetrievalError {
  if (error instanceof MemoryRetrievalError) {
    // Provider messages may include request content or upstream details; keep only the typed reason.
    return new MemoryRetrievalError(error.reason, `${label} failed`, error.retryable);
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    return new MemoryRetrievalError("timeout", `${label} timed out`);
  }
  return new MemoryRetrievalError("provider_unavailable", `${label} failed`);
}

function defaultTokenEstimator(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function identityKey(identity: VerifiedMemoryIdentity): string {
  return canonicalJson([
    identity.scope.tenantId,
    identity.scope.projectId,
    identity.scope.environment,
    identity.scope.namespace,
    identity.actor.kind,
    identity.actor.id,
    identity.actor.onBehalfOf ?? null,
    identity.subject.type,
    identity.subject.id,
    identity.agentId ?? null,
  ]);
}

function authorizedIdentityKey(authorized: AuthorizedScope): string {
  return canonicalJson([
    authorized.scope.tenantId,
    authorized.scope.projectId,
    authorized.scope.environment,
    authorized.scope.namespace,
    authorized.actor.kind,
    authorized.actor.id,
    authorized.actor.onBehalfOf ?? null,
    authorized.subject.type,
    authorized.subject.id,
    authorized.agentId ?? null,
  ]);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function validateRecallBudgetShape(value: unknown, label: string): void {
  if (value === undefined) return;
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid recall budget", [`${label}: must be an object`]);
  }
  for (const key of Object.keys(value)) {
    if (key !== "maxEntries" && key !== "maxTokens") {
      throw new MemoryValidationError("Invalid recall budget", [`${label}.${key}: unknown field`]);
    }
  }
  for (const key of ["maxEntries", "maxTokens"] as const) {
    const bound = value[key];
    if (
      bound !== undefined &&
      (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 0)
    ) {
      throw new MemoryValidationError("Invalid recall budget", [
        `${label}.${key}: must be a non-negative integer`,
      ]);
    }
  }
}

function normalizeGrant(raw: unknown, index: number): AuthorizedCategoryGrant {
  const label = `authorization.categories[${index}]`;
  if (!isPlainRecord(raw)) {
    throw new MemoryAuthorizationError("invalid_scope", `${label}: must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!["categoryId", "version", "retentionDays", "sourceVisible", "recall"].includes(key)) {
      throw new MemoryAuthorizationError("invalid_scope", `${label}.${key}: unknown field`);
    }
  }
  if (!isNonBlank(raw.categoryId)) {
    throw new MemoryAuthorizationError("invalid_scope", `${label}.categoryId: invalid`);
  }
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) {
    throw new MemoryAuthorizationError("invalid_scope", `${label}.version: invalid`);
  }
  if (
    raw.retentionDays !== undefined &&
    (typeof raw.retentionDays !== "number" ||
      !Number.isFinite(raw.retentionDays) ||
      raw.retentionDays <= 0)
  ) {
    throw new MemoryAuthorizationError("invalid_scope", `${label}.retentionDays: invalid`);
  }
  if (raw.sourceVisible !== undefined && typeof raw.sourceVisible !== "boolean") {
    throw new MemoryAuthorizationError("invalid_scope", `${label}.sourceVisible: invalid`);
  }
  try {
    validateRecallBudgetShape(raw.recall, `${label}.recall`);
  } catch (error) {
    throw new MemoryAuthorizationError(
      "invalid_scope",
      error instanceof Error ? error.message : `${label}.recall: invalid`,
    );
  }
  const grant: AuthorizedCategoryGrant = {
    categoryId: raw.categoryId,
    version: raw.version,
    ...(raw.retentionDays !== undefined
      ? { retentionDays: raw.retentionDays as number }
      : {}),
    ...(raw.sourceVisible !== undefined
      ? { sourceVisible: raw.sourceVisible as boolean }
      : {}),
    ...(raw.recall !== undefined
      ? { recall: jsonClone(raw.recall) as AuthorizedCategoryGrant["recall"] }
      : {}),
  };
  return grant;
}

function validateAuthorizedScope(
  result: unknown,
  request: AuthorizationRequest,
  identity: VerifiedMemoryIdentity,
): AuthorizedScope {
  if (result === null || result === undefined) {
    throw new MemoryAuthorizationError("unavailable");
  }
  if (!isPlainRecord(result)) {
    throw new MemoryAuthorizationError("invalid_scope");
  }
  for (const key of Object.keys(result)) {
    if (
      !["operation", "scope", "actor", "subject", "agentId", "categories", "recall"].includes(key)
    ) {
      throw new MemoryAuthorizationError("invalid_scope", `authorization.${key}: unknown field`);
    }
  }
  if (result.operation !== request.operation) {
    throw new MemoryAuthorizationError("invalid_scope", "Authorization operation mismatch");
  }
  let scope: Scope;
  let actor: AuthorizedScope["actor"];
  let subject: SubjectRef;
  try {
    scope = validateScope(result.scope);
    actor = validateActorRef(result.actor);
    subject = validateSubjectRef(result.subject);
  } catch {
    throw new MemoryAuthorizationError("invalid_scope");
  }
  if (result.agentId !== undefined && !isNonBlank(result.agentId)) {
    throw new MemoryAuthorizationError("invalid_scope");
  }
  if (!Array.isArray(result.categories)) {
    throw new MemoryAuthorizationError("invalid_scope", "Authorization categories must be an array");
  }
  try {
    validateRecallBudgetShape(result.recall, "authorization.recall");
  } catch (error) {
    throw new MemoryAuthorizationError(
      "invalid_scope",
      error instanceof Error ? error.message : "Invalid authorization recall budget",
    );
  }
  const authorized: AuthorizedScope = {
    operation: result.operation as MemoryOperation,
    scope,
    actor,
    subject,
    ...(result.agentId !== undefined ? { agentId: result.agentId as string } : {}),
    categories: result.categories.map((grant, index) => normalizeGrant(grant, index)),
    ...(result.recall !== undefined
      ? { recall: jsonClone(result.recall) as AuthorizedScope["recall"] }
      : {}),
  };
  if (authorizedIdentityKey(authorized) !== identityKey(identity)) {
    throw new MemoryAuthorizationError("invalid_scope", "Authorization scope does not match identity");
  }
  return authorized;
}

function validateTarget(target: unknown): MemoryTarget {
  if (!isPlainRecord(target)) {
    throw new MemoryValidationError("Invalid memory target", ["target: must be an object"]);
  }
  for (const key of Object.keys(target)) {
    if (key !== "category" && key !== "key") {
      throw new MemoryValidationError("Invalid memory target", [`target.${key}: unknown field`]);
    }
  }
  if (!isNonBlank(target.category)) {
    throw new MemoryValidationError("Invalid memory target", [
      "target.category: must be a non-blank string",
    ]);
  }
  if (!isNonBlank(target.key)) {
    throw new MemoryValidationError("Invalid memory target", [
      "target.key: must be a non-blank string",
    ]);
  }
  return { category: target.category, key: target.key };
}

function validateRecallQuery(query: unknown): RecallQuery {
  if (!isPlainRecord(query)) {
    throw new MemoryValidationError("Invalid recall query", ["query: must be an object"]);
  }
  for (const key of Object.keys(query)) {
    if (
      !["keys", "text", "categories", "limit", "maxTokens", "mode", "signal"].includes(key)
    ) {
      throw new MemoryValidationError("Invalid recall query", [`query.${key}: unknown field`]);
    }
  }
  if (
    query.mode !== undefined &&
    (typeof query.mode !== "string" ||
      !VALID_RETRIEVAL_MODES.includes(query.mode as RetrievalMode))
  ) {
    throw new MemoryValidationError("Invalid recall query", [
      'query.mode: must be "exact", "lexical", "semantic" or "hybrid"',
    ]);
  }
  if (query.signal !== undefined && !(query.signal instanceof AbortSignal)) {
    throw new MemoryValidationError("Invalid recall query", [
      "query.signal: must be an AbortSignal",
    ]);
  }
  if (query.keys !== undefined) {
    if (!Array.isArray(query.keys)) {
      throw new MemoryValidationError("Invalid recall query", ["query.keys: must be an array"]);
    }
    query.keys.forEach((item, index) => {
      if (!isPlainRecord(item)) {
        throw new MemoryValidationError("Invalid recall query", [
          `query.keys[${index}]: must be an object`,
        ]);
      }
      for (const key of Object.keys(item)) {
        if (key !== "categoryId" && key !== "key") {
          throw new MemoryValidationError("Invalid recall query", [
            `query.keys[${index}].${key}: unknown field`,
          ]);
        }
      }
      if (!isNonBlank(item.categoryId) || !isNonBlank(item.key)) {
        throw new MemoryValidationError("Invalid recall query", [
          `query.keys[${index}]: categoryId and key must be non-blank strings`,
        ]);
      }
    });
  }
  if (query.text !== undefined && typeof query.text !== "string") {
    throw new MemoryValidationError("Invalid recall query", ["query.text: must be a string"]);
  }
  if (query.categories !== undefined) {
    if (
      !Array.isArray(query.categories) ||
      query.categories.some((item) => !isNonBlank(item))
    ) {
      throw new MemoryValidationError("Invalid recall query", [
        "query.categories: must be non-blank strings",
      ]);
    }
  }
  for (const key of ["limit", "maxTokens"] as const) {
    const value = query[key];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    ) {
      throw new MemoryValidationError("Invalid recall query", [
        `query.${key}: must be a non-negative integer`,
      ]);
    }
  }
  const { signal, ...serializable } = query;
  return {
    ...(jsonClone(serializable) as unknown as RecallQuery),
    ...(signal !== undefined ? { signal: signal as AbortSignal } : {}),
  };
}

function validateListQuery(query: unknown): ListQuery {
  if (query === undefined) return {};
  if (!isPlainRecord(query)) {
    throw new MemoryValidationError("Invalid list query", ["query: must be an object"]);
  }
  for (const key of Object.keys(query)) {
    if (key !== "categories" && key !== "limit") {
      throw new MemoryValidationError("Invalid list query", [`query.${key}: unknown field`]);
    }
  }
  if (
    query.categories !== undefined &&
    (!Array.isArray(query.categories) ||
      query.categories.some((item) => !isNonBlank(item)))
  ) {
    throw new MemoryValidationError("Invalid list query", [
      "query.categories: must be non-blank strings",
    ]);
  }
  if (
    query.limit !== undefined &&
    (typeof query.limit !== "number" || !Number.isSafeInteger(query.limit) || query.limit < 0)
  ) {
    throw new MemoryValidationError("Invalid list query", [
      "query.limit: must be a non-negative integer",
    ]);
  }
  return jsonClone(query) as unknown as ListQuery;
}

function validateLimits(limits: MemoryClientLimits | undefined): {
  maxEntries: number;
  maxTokens: number;
  candidateWindow: number;
} {
  const maxEntries = limits?.maxEntries ?? 10;
  const maxTokens = limits?.maxTokens ?? 512;
  const candidateWindow = limits?.candidateWindow ?? MAX_RECALL_CANDIDATES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new MemoryValidationError("Invalid memory client limits", [
      "limits.maxEntries: must be a positive integer",
    ]);
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
    throw new MemoryValidationError("Invalid memory client limits", [
      "limits.maxTokens: must be a non-negative integer",
    ]);
  }
  if (!Number.isSafeInteger(candidateWindow) || candidateWindow < 1) {
    throw new MemoryValidationError("Invalid memory client limits", [
      "limits.candidateWindow: must be a positive integer",
    ]);
  }
  return { maxEntries, maxTokens, candidateWindow };
}

function requireStore(store: MemoryStore): void {
  if (!store || typeof store !== "object") {
    throw new MemoryStoreUnavailableError("A memory store is required", false);
  }
  for (const method of [
    "remember",
    "correct",
    "forget",
    "inspect",
    "list",
    "queryCandidates",
    "deletionStatus",
  ] as const) {
    if (typeof (store as unknown as Record<string, unknown>)[method] !== "function") {
      throw new MemoryStoreUnavailableError(
        `Memory store is missing required method "${method}"`,
        false,
      );
    }
  }
}

function cloneReceipt(receipt: MemoryReceipt): MemoryReceipt {
  return jsonClone(receipt);
}

function cloneDeletionReceipt(receipt: DeletionReceipt): DeletionReceipt {
  return jsonClone(receipt);
}

export function createMemoryClient(options: MemoryClientOptions): BoundMemory {
  requireStore(options.store);
  if (!options.clock || typeof options.clock.now !== "function") {
    throw new MemoryValidationError("Invalid memory client", ["clock: now() is required"]);
  }
  if (
    !options.authorizer ||
    typeof options.authorizer.authorize !== "function"
  ) {
    throw new MemoryAuthorizationError("unavailable");
  }
  if (
    !options.categories ||
    typeof options.categories.resolve !== "function" ||
    typeof options.categories.validateValue !== "function" ||
    typeof options.categories.searchableFields !== "function" ||
    typeof options.categories.assertSubjectAllowed !== "function"
  ) {
    throw new MemoryValidationError("Invalid memory client", [
      "categories: a category registry is required",
    ]);
  }
  const identity = validateVerifiedIdentity(options.identity);
  const limits = validateLimits(options.limits);
  const estimator = options.tokenEstimator ?? defaultTokenEstimator;
  if (typeof estimator !== "function") {
    throw new MemoryValidationError("Invalid memory client", [
      "tokenEstimator: must be a function",
    ]);
  }
  const retrieval =
    options.retrieval !== undefined ? normalizeRetrievalBinding(options.retrieval) : undefined;
  const store = options.store;
  const clock = options.clock;
  const categories = options.categories;
  const authorizer = options.authorizer;

  const nowIso = (): string => {
    const value = clock.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new MemoryValidationError("Invalid clock", ["clock.now(): must return a valid Date"]);
    }
    return value.toISOString();
  };

  const callStore = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw new MemoryStoreUnavailableError("Memory store operation failed");
    }
  };

  const authorize = async (
    operation: MemoryOperation,
    requestDetails: {
      now: string;
      categoryId?: string;
      categoryVersion?: number;
      key?: string;
      recordId?: string;
    },
  ): Promise<AuthorizedScope> => {
    const request: AuthorizationRequest = {
      operation,
      identity: jsonClone(identity),
      ...requestDetails,
    };
    let raw: unknown;
    try {
      raw = await authorizer.authorize(request);
    } catch {
      throw new MemoryAuthorizationError("unavailable");
    }
    return validateAuthorizedScope(raw, request, identity);
  };

  const effectiveGrants = (
    authorized: AuthorizedScope,
    categoryFilter?: readonly string[],
  ): Array<{
    grant: AuthorizedCategoryGrant;
    category: MemoryCategoryDefinition;
    key: string;
  }> => {
    const out: Array<{
      grant: AuthorizedCategoryGrant;
      category: MemoryCategoryDefinition;
      key: string;
    }> = [];
    const seen = new Set<string>();
    for (const grant of authorized.categories) {
      if (categoryFilter && !categoryFilter.includes(grant.categoryId)) continue;
      const key = canonicalJson([grant.categoryId, grant.version]);
      if (seen.has(key)) continue;
      const category = categories.resolve(grant.categoryId, grant.version);
      if (!category) continue;
      seen.add(key);
      out.push({ grant, category, key });
    }
    return out;
  };

  const effectiveRetentionDays = (
    category: MemoryCategoryDefinition,
    keyDef: { readonly retentionDays?: number },
    grant: AuthorizedCategoryGrant,
  ): number => {
    const base = keyDef.retentionDays ?? category.retentionDays;
    const value = grant.retentionDays !== undefined ? Math.min(base, grant.retentionDays) : base;
    return validatePositiveNumber(value, "retentionDays");
  };

  const findEffectiveGrant = (
    authorized: AuthorizedScope,
    categoryId: string,
    version: number,
  ): AuthorizedCategoryGrant | undefined =>
    authorized.categories.find(
      (grant) => grant.categoryId === categoryId && grant.version === version,
    );

  const stripSourceUnlessAllowed = (
    record: MemoryRecord,
    grant: AuthorizedCategoryGrant,
  ): VisibleRecord => {
    const clone = jsonClone(record) as unknown as VisibleRecord & { source?: SourceRef };
    if (grant.sourceVisible === true) {
      clone.source = jsonClone(record.source);
    } else {
      delete clone.source;
    }
    return clone;
  };

  return {
    async remember(target, value, source, operationId) {
      const validatedTarget = validateTarget(target);
      const operation = validateOperationId(operationId);
      const validatedSource = validateSourceRef(source);
      const now = nowIso();
      validateIsoInstant(now, "now");
      const category = categories.resolveLatest(validatedTarget.category);
      if (!category) {
        throw new MemoryValidationError("Invalid memory category", [
          `target.category: unknown category "${validatedTarget.category}"`,
        ]);
      }
      categories.assertSubjectAllowed(category, identity.subject.type);
      categories.validateValue(category, validatedTarget.key, value);
      const keyDef = category.keys[validatedTarget.key];
      if (!keyDef) {
        throw new MemoryValidationError("Invalid memory target", [
          `target.key: unknown key "${validatedTarget.key}"`,
        ]);
      }
      const authorized = await authorize("remember", {
        now,
        categoryId: category.id,
        categoryVersion: category.version,
        key: validatedTarget.key,
      });
      const grant = findEffectiveGrant(authorized, category.id, category.version);
      if (!grant) throw new MemoryAuthorizationError("denied");
      const retentionDays = effectiveRetentionDays(category, keyDef, grant);
      const receipt = await callStore(() =>
        store.remember({
          authorized,
          now,
          categoryId: category.id,
          categoryVersion: category.version,
          key: validatedTarget.key,
          value: structuredClone(value),
          source: jsonClone(validatedSource),
          retentionDays,
          operationId: operation,
        }),
      );
      return cloneReceipt(receipt);
    },

    async correct(id, expectedVersion, value, source, operationId) {
      const recordId = validateRecordId(id);
      const expected = validateVersion(expectedVersion, "expected");
      const validatedSource = validateSourceRef(source);
      const operation = validateOperationId(operationId);
      const now = nowIso();
      const authorized = await authorize("correct", { now, recordId });
      if (authorized.categories.length === 0) throw new MemoryAuthorizationError("denied");
      const record = await callStore(() =>
        store.inspect({
          authorized: { ...authorized, operation: "inspect" },
          now,
          recordId,
        }),
      );
      if (!record) throw new MemoryNotFoundError();
      const category = categories.resolve(record.category, record.categoryVersion);
      if (!category) throw new MemoryNotFoundError();
      const grant = findEffectiveGrant(authorized, record.category, record.categoryVersion);
      if (!grant) throw new MemoryNotFoundError();
      categories.assertSubjectAllowed(category, identity.subject.type);
      categories.validateValue(category, record.key, value);
      const keyDef = category.keys[record.key];
      if (!keyDef) throw new MemoryNotFoundError();
      const retentionDays = effectiveRetentionDays(category, keyDef, grant);
      const receipt = await callStore(() =>
        store.correct({
          authorized,
          now,
          recordId,
          expected,
          value: structuredClone(value),
          source: jsonClone(validatedSource),
          retentionDays,
          operationId: operation,
        }),
      );
      return cloneReceipt(receipt);
    },

    async forget(id, expectedVersion, operationId) {
      const recordId = validateRecordId(id);
      const expected = validateVersion(expectedVersion, "expected");
      const operation = validateOperationId(operationId);
      const now = nowIso();
      const authorized = await authorize("forget", { now, recordId });
      if (authorized.categories.length === 0) throw new MemoryNotFoundError();
      const receipt = await callStore(() =>
        store.forget({ authorized, now, recordId, expected, operationId: operation }),
      );
      return cloneDeletionReceipt(receipt);
    },

    async inspect(id) {
      const recordId = validateRecordId(id);
      const now = nowIso();
      const authorized = await authorize("inspect", { now, recordId });
      if (authorized.categories.length === 0) throw new MemoryNotFoundError();
      const record = await callStore(() =>
        store.inspect({ authorized, now, recordId }),
      );
      if (!record) throw new MemoryNotFoundError();
      const category = categories.resolve(record.category, record.categoryVersion);
      const grant = findEffectiveGrant(authorized, record.category, record.categoryVersion);
      if (!category || !grant) throw new MemoryNotFoundError();
      return stripSourceUnlessAllowed(record, grant);
    },

    async list(query) {
      const validated = validateListQuery(query);
      const now = nowIso();
      const authorized = await authorize("list", { now });
      const grants = effectiveGrants(authorized, validated.categories);
      const limit = Math.min(validated.limit ?? limits.maxEntries, limits.maxEntries);
      if (grants.length === 0) return { records: [], truncated: false };
      const scoped: AuthorizedScope = {
        ...authorized,
        categories: grants.map((entry) => entry.grant),
      };
      const candidateLimit = Math.min(limits.candidateWindow, limit + 1);
      const result = await callStore(() =>
        store.list({ authorized: scoped, now, candidateLimit }),
      );
      const grantById = new Map(grants.map((entry) => [entry.key, entry.grant]));
      const records = result.records.slice(0, limit).map((record) => {
        const grant = grantById.get(
          canonicalJson([record.category, record.categoryVersion]),
        );
        if (!grant) throw new MemoryNotFoundError();
        return stripSourceUnlessAllowed(record, grant);
      });
      return {
        records,
        truncated: result.truncated || result.records.length > limit,
      };
    },

    async recall(query) {
      const validated = validateRecallQuery(query);
      const now = nowIso();
      const authorized = await authorize("recall", { now });
      const grants = effectiveGrants(authorized, validated.categories);
      const hasExplicit = (validated.keys?.length ?? 0) > 0;
      const hasText = (validated.text ?? "").trim().length > 0;
      const mode: RetrievalMode = validated.mode ?? "lexical";
      const emptyPage = (
        degraded: readonly DegradedRetrievalReason[] = [],
      ): RecallPage => ({
        items: [],
        formatted: "",
        estimatedTokens: 0,
        truncated: false,
        ...(degraded.length > 0 ? { degraded } : {}),
      });
      if (!hasExplicit && !hasText) return emptyPage();
      if (grants.length === 0) return emptyPage();

      const scoped: AuthorizedScope = {
        ...authorized,
        categories: grants.map((entry) => entry.grant),
      };
      const searchableFields: Record<string, Record<string, readonly string[]>> = {};
      const categoryByKey = new Map<string, MemoryCategoryDefinition>();
      for (const entry of grants) {
        categoryByKey.set(entry.key, entry.category);
        if (!searchableFields[entry.category.id]) {
          const keyMap: Record<string, readonly string[]> = {};
          for (const keyName of Object.keys(entry.category.keys)) {
            keyMap[keyName] = categories.searchableFields(entry.category, keyName);
          }
          searchableFields[entry.category.id] = keyMap;
        }
      }
      const keysForStore =
        validated.keys !== undefined
          ? validated.keys.map((key): RecallKeyTarget => ({ ...key }))
          : undefined;
      const queryStore = (
        optionsForQuery: { readonly keys?: readonly RecallKeyTarget[]; readonly text?: string },
      ): Promise<{ readonly records: readonly MemoryRecord[]; readonly truncated: boolean }> =>
        callStore(() =>
          store.queryCandidates({
            authorized: scoped,
            now,
            ...(optionsForQuery.keys !== undefined ? { keys: optionsForQuery.keys } : {}),
            ...(optionsForQuery.text !== undefined ? { text: optionsForQuery.text } : {}),
            searchableFields,
            candidateLimit: limits.candidateWindow,
          }),
        );

      const semanticRequested = (mode === "semantic" || mode === "hybrid") && hasText;
      let degraded: DegradedRetrievalReason[] = [];
      let effectiveMode: RetrievalMode = mode;
      let fallbackToLexical = false;
      let semanticCandidates: SemanticCandidate[] = [];
      let semanticTruncated = false;

      // Explicit-only lookups never require an embedding provider.
      let lexicalCandidates: { readonly records: readonly MemoryRecord[]; readonly truncated: boolean } =
        { records: [], truncated: false };
      let explicitCandidates: { readonly records: readonly MemoryRecord[]; readonly truncated: boolean } =
        { records: [], truncated: false };
      let lexicalFetched = false;
      let explicitFetched = false;
      const fetchLexical = async (): Promise<void> => {
        if (lexicalFetched) return;
        lexicalFetched = true;
        lexicalCandidates = await queryStore({
          ...(keysForStore !== undefined ? { keys: keysForStore } : {}),
          ...(validated.text !== undefined ? { text: validated.text } : {}),
        });
      };
      const fetchExplicit = async (): Promise<void> => {
        if (explicitFetched) return;
        explicitFetched = true;
        explicitCandidates = await queryStore(
          keysForStore !== undefined ? { keys: keysForStore } : {},
        );
      };

      const markDegraded = (reason: MemoryRetrievalError): boolean => {
        if (
          reason.reason === "aborted" ||
          reason.reason === "identity_mismatch" ||
          reason.reason === "unsupported_mode"
        ) {
          return false;
        }
        const degradable: readonly string[] = [
          "provider_unavailable",
          "timeout",
          "malformed_vector",
          "egress_denied",
          "index_unavailable",
        ];
        if (retrieval?.fallback === "lexical" && degradable.includes(reason.reason)) {
          degraded = [
            {
              code: reason.reason as DegradedRetrievalCode,
              fallback: "lexical",
            },
          ];
          fallbackToLexical = true;
          return true;
        }
        return false;
      };

      if (semanticRequested) {
        if (!retrieval) {
          throw new MemoryRetrievalError(
            "unsupported_mode",
            "Semantic retrieval requires a client retrieval binding",
            false,
          );
        }
        if (!isSemanticStore(store)) {
          throw new MemoryRetrievalError(
            "unsupported_mode",
            "The configured memory store does not support semantic candidates",
            false,
          );
        }
        if (!retrieval.provider.capabilities.supportsQuery) {
          throw new MemoryRetrievalError(
            "unsupported_mode",
            "The configured embedding provider does not support query encoding",
            false,
          );
        }
        assertProviderMatchesIndex(retrieval.provider, retrieval.index);
        if (retrieval.provider.capabilities.remote && !retrieval.allowRemoteQueryText) {
          const denied = new MemoryRetrievalError(
            "egress_denied",
            "Remote embedding of query text is not permitted by the retrieval binding",
            false,
          );
          if (!markDegraded(denied)) throw denied;
        }
        if (validated.signal?.aborted) {
          throw new MemoryRetrievalError("aborted", "Recall aborted", false);
        }
        if (!fallbackToLexical) {
          if (mode === "hybrid") {
            await fetchLexical();
          } else if (hasExplicit) {
            await fetchExplicit();
          }
          try {
            const rawVector = await runRetrievalCall(
              "Embedding provider query",
              (signal) =>
                retrieval.provider.encodeQuery(validated.text!, {
                  ...(signal !== undefined ? { signal } : {}),
                }),
              {
                ...(retrieval.timeoutMs !== undefined ? { timeoutMs: retrieval.timeoutMs } : {}),
                ...(validated.signal !== undefined ? { signal: validated.signal } : {}),
              },
            );
            const queryVector = validateEmbeddingValues(
              (rawVector as { values?: unknown } | undefined)?.values,
              retrieval.index.dimensions,
              "query embedding",
            );
            let semanticResult: SemanticCandidateResult;
            try {
              const rawResult = await callStore(() =>
                store.querySemanticCandidates({
                  authorized: scoped,
                  now,
                  index: retrieval.index,
                  queryVector: queryVector.values,
                  limit: limits.candidateWindow,
                  minSimilarity: retrieval.minSimilarity,
                }),
              );
              if (!rawResult || !Array.isArray(rawResult.candidates)) {
                throw new MemoryRetrievalError(
                  "index_unavailable",
                  "Semantic candidate response is malformed",
                );
              }
              semanticResult = rawResult;
            } catch (error) {
              if (error instanceof MemoryRetrievalError) throw error;
              if (error instanceof MemoryStoreUnavailableError) throw error;
              throw new MemoryRetrievalError(
                "index_unavailable",
                "Semantic index query failed",
              );
            }
            semanticTruncated = semanticResult.truncated === true;
            const inspectAuthorized: AuthorizedScope = {
              ...scoped,
              operation: "inspect",
            };
            const inspectedById = new Map<string, MemoryRecord | null>();
            const revalidated: SemanticCandidate[] = [];
            for (const candidate of semanticResult.candidates) {
              if (
                !candidate ||
                typeof candidate !== "object" ||
                typeof candidate.similarity !== "number" ||
                !Number.isFinite(candidate.similarity)
              ) {
                continue;
              }
              if (candidate.similarity < retrieval.minSimilarity) continue;
              const candidateRecord = candidate.record;
              if (
                !candidateRecord ||
                typeof candidateRecord.id !== "string" ||
                candidateRecord.id.length === 0
              ) {
                continue;
              }
              const candidateGrant = grants.find(
                (entry) =>
                  entry.grant.categoryId === candidateRecord.category &&
                  entry.grant.version === candidateRecord.categoryVersion,
              );
              if (!candidateGrant) continue;
              let live = inspectedById.get(candidateRecord.id);
              if (live === undefined) {
                try {
                  live =
                    (await callStore(() =>
                      store.inspect({
                        authorized: inspectAuthorized,
                        now,
                        recordId: candidateRecord.id,
                      }),
                    )) ?? null;
                } catch (error) {
                  if (
                    error instanceof MemoryNotFoundError ||
                    error instanceof MemoryAuthorizationError
                  ) {
                    live = null;
                  } else {
                    throw error;
                  }
                }
                inspectedById.set(candidateRecord.id, live);
              }
              if (!live) continue;
              if (
                live.id !== candidateRecord.id ||
                live.generation !== candidateRecord.generation ||
                live.revision !== candidateRecord.revision ||
                live.category !== candidateRecord.category ||
                live.key !== candidateRecord.key
              ) {
                continue;
              }
              const liveGrant = grants.find(
                (entry) =>
                  entry.grant.categoryId === live.category &&
                  entry.grant.version === live.categoryVersion,
              );
              if (!liveGrant) continue;
              revalidated.push({ record: live, similarity: candidate.similarity });
            }
            semanticCandidates = revalidated;
          } catch (error) {
            const retrievalError =
              error instanceof MemoryRetrievalError
                ? error
                : mapRetrievalCallError("Embedding provider query", error);
            if (!markDegraded(retrievalError)) throw retrievalError;
          }
        }
      } else if (mode === "semantic" || mode === "hybrid") {
        // No query text: only explicit keys can match, with zero provider calls.
        if (hasExplicit) await fetchExplicit();
      }

      if (fallbackToLexical) {
        effectiveMode = "lexical";
        semanticCandidates = [];
        semanticTruncated = false;
        await fetchLexical();
      } else if (mode === "lexical") {
        await fetchLexical();
      } else if (mode === "exact" || mode === "semantic") {
        if (hasExplicit) await fetchExplicit();
      } else if (mode === "hybrid" && !semanticRequested) {
        if (hasExplicit) await fetchExplicit();
      }

      const useLexicalSet =
        mode === "lexical" ||
        fallbackToLexical ||
        (mode === "hybrid" && semanticRequested);
      const rankingCandidates: readonly MemoryRecord[] = useLexicalSet
        ? lexicalCandidates.records
        : explicitCandidates.records;
      const rankingTruncated = useLexicalSet
        ? lexicalCandidates.truncated || semanticTruncated
        : explicitCandidates.truncated || semanticTruncated;

      const globalMaxEntries = Math.min(
        limits.maxEntries,
        authorized.recall?.maxEntries ?? Number.POSITIVE_INFINITY,
        validated.limit ?? Number.POSITIVE_INFINITY,
      );
      const globalMaxTokens = Math.min(
        limits.maxTokens,
        authorized.recall?.maxTokens ?? Number.POSITIVE_INFINITY,
        validated.maxTokens ?? Number.POSITIVE_INFINITY,
      );
      if (!Number.isSafeInteger(globalMaxEntries) && Number.isFinite(globalMaxEntries)) {
        throw new MemoryValidationError("Invalid recall budget", [
          "effective maxEntries must be an integer",
        ]);
      }
      const budgetFor = (record: MemoryRecord): RankingCategoryBudget => {
        const key = canonicalJson([record.category, record.categoryVersion]);
        const entry = grants.find((candidate) => candidate.key === key);
        const category = categoryByKey.get(key) ?? entry?.category;
        if (!entry || !category) return { maxEntries: 0, maxTokens: 0 };
        const maxEntries = Math.min(
          category.recall.maxEntries,
          entry.grant.recall?.maxEntries ?? Number.POSITIVE_INFINITY,
        );
        const maxTokens = Math.min(
          category.recall.maxTokens,
          entry.grant.recall?.maxTokens ?? Number.POSITIVE_INFINITY,
        );
        return { maxEntries, maxTokens };
      };
      const effectiveSemantic =
        !fallbackToLexical && (effectiveMode === "semantic" || effectiveMode === "hybrid");
      const packed = rankAndPack({
        candidates: rankingCandidates,
        ...(validated.keys !== undefined ? { explicitKeys: validated.keys } : {}),
        ...(validated.text !== undefined ? { text: validated.text } : {}),
        searchableFields,
        tokenEstimator: estimator,
        maxEntries: Number.isFinite(globalMaxEntries) ? globalMaxEntries : limits.maxEntries,
        maxTokens: Number.isFinite(globalMaxTokens) ? globalMaxTokens : limits.maxTokens,
        categoryBudgetFor: budgetFor,
        candidatesTruncated: rankingTruncated,
        mode: effectiveMode,
        ...(effectiveSemantic ? { semanticCandidates } : {}),
      });
      const items: RecallItem[] = packed.entries.map((entry) => {
        const record = entry.record;
        const key = canonicalJson([record.category, record.categoryVersion]);
        const grantEntry = grants.find((candidate) => candidate.key === key);
        if (!grantEntry) throw new MemoryNotFoundError();
        const visible = stripSourceUnlessAllowed(record, grantEntry.grant);
        return {
          id: visible.id,
          category: visible.category,
          categoryVersion: visible.categoryVersion,
          key: visible.key,
          generation: visible.generation,
          revision: visible.revision,
          value: jsonClone(visible.value),
          ...(visible.source !== undefined ? { source: jsonClone(visible.source) } : {}),
          recordedAt: visible.recordedAt,
          validFrom: visible.validFrom,
          ...(visible.validTo !== undefined ? { validTo: visible.validTo } : {}),
          expiresAt: visible.expiresAt,
          reasonCode: entry.reasonCode,
          estimatedTokens: entry.estimatedTokens,
          formatted: entry.formatted,
        };
      });
      return {
        items,
        formatted: packed.formatted,
        estimatedTokens: packed.estimatedTokens,
        truncated: packed.truncated,
        ...(degraded.length > 0 ? { degraded } : {}),
      };
    },

    async deletionStatus(recordId) {
      const id = validateRecordId(recordId);
      const now = nowIso();
      const authorized = await authorize("inspect-deletion", { now, recordId: id });
      if (authorized.categories.length === 0) throw new MemoryNotFoundError();
      const receipt = await callStore(() =>
        store.deletionStatus({ authorized, now, recordId: id }),
      );
      if (!receipt) throw new MemoryNotFoundError();
      return cloneDeletionReceipt(receipt);
    },
  };
}
