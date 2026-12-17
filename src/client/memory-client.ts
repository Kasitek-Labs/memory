import type { AuthorizedCategoryGrant, MemoryCategoryDefinition } from "../contracts/categories.js";
import {
  MemoryAuthorizationError,
  MemoryError,
  MemoryNotFoundError,
  MemoryStoreUnavailableError,
  MemoryValidationError,
} from "../contracts/errors.js";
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
    if (!["keys", "text", "categories", "limit", "maxTokens"].includes(key)) {
      throw new MemoryValidationError("Invalid recall query", [`query.${key}: unknown field`]);
    }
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
  return jsonClone(query) as unknown as RecallQuery;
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
      if (!hasExplicit && !hasText) {
        return { items: [], formatted: "", estimatedTokens: 0, truncated: false };
      }
      if (grants.length === 0) {
        return { items: [], formatted: "", estimatedTokens: 0, truncated: false };
      }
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
      const candidates = await callStore(() =>
        store.queryCandidates({
          authorized: scoped,
          now,
          ...(validated.keys !== undefined
            ? { keys: validated.keys.map((key): RecallKeyTarget => ({ ...key })) }
            : {}),
          ...(validated.text !== undefined ? { text: validated.text } : {}),
          searchableFields,
          candidateLimit: limits.candidateWindow,
        }),
      );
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
      const packed = rankAndPack({
        candidates: candidates.records,
        ...(validated.keys !== undefined ? { explicitKeys: validated.keys } : {}),
        ...(validated.text !== undefined ? { text: validated.text } : {}),
        searchableFields,
        tokenEstimator: estimator,
        maxEntries: Number.isFinite(globalMaxEntries) ? globalMaxEntries : limits.maxEntries,
        maxTokens: Number.isFinite(globalMaxTokens) ? globalMaxTokens : limits.maxTokens,
        categoryBudgetFor: budgetFor,
        candidatesTruncated: candidates.truncated,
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
