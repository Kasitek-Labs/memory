import type { AuthorizedCategoryGrant, RecallBudget } from "./categories.js";
import type {
  ActorRef,
  DeletionReceipt,
  MemoryCleanupTask,
  MemoryOperation,
  MemoryReceipt,
  MemoryRecord,
  MemoryVersion,
  RecallKeyTarget,
  Scope,
  SourceRef,
  SubjectRef,
  VerifiedMemoryIdentity,
} from "./types.js";

export type SearchableFieldPolicy = Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
>;

export interface AuthorizationRequest {
  readonly operation: MemoryOperation;
  readonly identity: VerifiedMemoryIdentity;
  readonly now: string;
  readonly categoryId?: string;
  readonly categoryVersion?: number;
  readonly key?: string;
  readonly recordId?: string;
}

export interface AuthorizedScope {
  readonly operation: MemoryOperation;
  readonly scope: Scope;
  readonly actor: ActorRef;
  readonly subject: SubjectRef;
  readonly agentId?: string;
  readonly categories: readonly AuthorizedCategoryGrant[];
  readonly recall?: Partial<RecallBudget>;
}

export interface MemoryAuthorizer {
  authorize(request: AuthorizationRequest): Promise<AuthorizedScope> | AuthorizedScope;
}

export interface ScopedRememberRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly categoryId: string;
  readonly categoryVersion: number;
  readonly key: string;
  readonly value: unknown;
  readonly source: SourceRef;
  readonly retentionDays: number;
  readonly operationId: string;
}

export interface ScopedCorrectRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly recordId: string;
  readonly expected: MemoryVersion;
  readonly value: unknown;
  readonly source: SourceRef;
  readonly retentionDays: number;
  readonly operationId: string;
}

export interface ScopedForgetRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly recordId: string;
  readonly expected: MemoryVersion;
  readonly operationId: string;
}

export interface ScopedInspectRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly recordId: string;
}

export interface ScopedListRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly candidateLimit: number;
}

export interface ScopedRecallRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly keys?: readonly RecallKeyTarget[];
  readonly text?: string;
  readonly searchableFields: SearchableFieldPolicy;
  readonly candidateLimit: number;
}

export interface ScopedDeletionStatusRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly recordId: string;
}

export interface CandidateResult {
  readonly records: readonly MemoryRecord[];
  readonly truncated: boolean;
}

export interface CleanupSweepRequest {
  readonly now: string;
  readonly limit?: number;
}

export type MemoryCleanupHook = (task: MemoryCleanupTask) => void | Promise<void>;


export interface ImportedMemoryReceipt {
  readonly actor: ActorRef;
  readonly agentId?: string;
  readonly operationId: string;
  readonly kind: "remember" | "correct" | "forget";
  readonly generation: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly status?: "pending" | "complete" | "failed-retryable";
  readonly attempts?: number;
  readonly completedAt?: string;
  /**
   * Canonical command inputs used to reproduce the replay digest. The value
   * is the current revision value for the latest remember/correct receipt.
   */
  readonly replay?: {
    readonly expected?: MemoryVersion;
    readonly value?: unknown;
    readonly source?: SourceRef;
  };
}

export interface ImportedMemoryRecordRequest {
  readonly scope: Scope;
  readonly subject: SubjectRef;
  readonly recordId: string;
  readonly categoryId: string;
  readonly categoryVersion: number;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly state: "active" | "forgotten" | "expired";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly current?: {
    readonly value: unknown;
    readonly source: SourceRef;
    readonly actor: ActorRef;
    readonly recordedAt: string;
    readonly validFrom: string;
    readonly validTo?: string;
    readonly expiresAt: string;
  };
  readonly receipt?: ImportedMemoryReceipt;
  readonly pendingCleanup?: {
    readonly kind: "forget" | "expire";
    readonly attempts: number;
    readonly createdAt: string;
    readonly retryAt?: string;
  };
  readonly erasedAt?: string;
}

export interface ImportedMemoryRecordResult {
  readonly recordId: string;
  readonly generation: number;
  readonly revision: number;
  readonly inserted: boolean;
}

export interface MemoryStore {
  remember(request: ScopedRememberRequest): Promise<MemoryReceipt>;
  correct(request: ScopedCorrectRequest): Promise<MemoryReceipt>;
  forget(request: ScopedForgetRequest): Promise<DeletionReceipt>;
  inspect(request: ScopedInspectRequest): Promise<MemoryRecord | undefined>;
  list(request: ScopedListRequest): Promise<CandidateResult>;
  queryCandidates(request: ScopedRecallRequest): Promise<CandidateResult>;
  deletionStatus(
    request: ScopedDeletionStatusRequest,
  ): Promise<DeletionReceipt | undefined>;
  /** Offline migration/restore support implemented by persistent adapters. */
  importRecord?(request: ImportedMemoryRecordRequest): Promise<ImportedMemoryRecordResult>;
  sweep?(request: CleanupSweepRequest): Promise<{
    readonly expired: number;
    readonly processed: number;
    readonly completed: number;
    readonly failed: number;
  }>;
}
