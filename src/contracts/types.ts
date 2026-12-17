import type { DegradedRetrievalReason, RetrievalMode } from "./embeddings.js";

export interface Scope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly namespace: string;
}

export type ActorKind = "service" | "user" | "delegated";

export interface ActorRef {
  readonly kind: ActorKind;
  readonly id: string;
  readonly onBehalfOf?: string;
}

export interface SubjectRef {
  readonly type: string;
  readonly id: string;
}

/** Reference to an authorized event. It intentionally carries no transcript content. */
export interface SourceRef {
  readonly type: string;
  readonly id: string;
  readonly occurredAt?: string;
}

export interface MemoryVersion {
  readonly generation: number;
  readonly revision: number;
}

export interface MemoryRecord {
  readonly id: string;
  readonly scope: Scope;
  readonly subject: SubjectRef;
  readonly category: string;
  readonly categoryVersion: number;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly value: unknown;
  readonly source: SourceRef;
  readonly actor: ActorRef;
  readonly recordedAt: string;
  readonly validFrom: string;
  readonly validTo?: string;
  readonly expiresAt: string;
}

export interface VisibleRecord extends Omit<MemoryRecord, "source"> {
  readonly source?: SourceRef;
}

export interface MemoryReceipt extends MemoryVersion {
  readonly id: string;
  readonly operationId: string;
}

export type DeletionStatus = "pending" | "complete" | "failed-retryable";

export interface DeletionReceipt extends MemoryReceipt {
  readonly status: DeletionStatus;
  readonly attempts: number;
  readonly completedAt?: string;
}

export interface MemoryCleanupTask {
  readonly id: string;
  readonly kind: "forget" | "expire";
  readonly recordId: string;
  readonly generation: number;
  readonly attempts: number;
}

export interface CleanupReport {
  readonly expired: number;
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
}

export interface MemoryClock {
  now(): Date;
}

export type TokenEstimator = (text: string) => number;

export interface VerifiedMemoryIdentity {
  readonly scope: Scope;
  readonly actor: ActorRef;
  readonly subject: SubjectRef;
  readonly agentId?: string;
}

export type MemoryOperation =
  | "remember"
  | "correct"
  | "forget"
  | "recall"
  | "inspect"
  | "list"
  | "inspect-deletion";

export interface MemoryTarget {
  readonly category: string;
  readonly key: string;
}

export interface RecallKeyTarget {
  readonly categoryId: string;
  readonly key: string;
}

export interface RecallQuery {
  readonly keys?: readonly RecallKeyTarget[];
  readonly text?: string;
  readonly categories?: readonly string[];
  readonly limit?: number;
  readonly maxTokens?: number;
  readonly mode?: RetrievalMode;
  /** Optional caller cancellation signal. Never serialized or logged. */
  readonly signal?: AbortSignal;
}

export interface ListQuery {
  readonly categories?: readonly string[];
  readonly limit?: number;
}

export type RecallReasonCode =
  | "explicit-key"
  | "lexical-match"
  | "semantic-match"
  | "lexical+semantic"
  | "explicit-key+lexical"
  | "explicit-key+semantic"
  | "explicit-key+lexical+semantic";

export interface RecallItem {
  readonly id: string;
  readonly category: string;
  readonly categoryVersion: number;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly value: unknown;
  readonly source?: SourceRef;
  readonly recordedAt: string;
  readonly validFrom: string;
  readonly validTo?: string;
  readonly expiresAt: string;
  readonly reasonCode: RecallReasonCode;
  readonly estimatedTokens: number;
  readonly formatted: string;
}

export interface RecallPage {
  readonly items: readonly RecallItem[];
  readonly formatted: string;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
  /** Present only when an explicitly configured optional fallback was used. */
  readonly degraded?: readonly DegradedRetrievalReason[];
}

export interface ListResult {
  readonly records: readonly VisibleRecord[];
  readonly truncated: boolean;
}

export interface BoundMemory {
  remember(
    target: MemoryTarget,
    value: unknown,
    source: SourceRef,
    operationId: string,
  ): Promise<MemoryReceipt>;
  correct(
    id: string,
    expected: MemoryVersion,
    value: unknown,
    source: SourceRef,
    operationId: string,
  ): Promise<MemoryReceipt>;
  forget(
    id: string,
    expected: MemoryVersion,
    operationId: string,
  ): Promise<DeletionReceipt>;
  recall(query: RecallQuery): Promise<RecallPage>;
  inspect(id: string): Promise<VisibleRecord>;
  list(query?: ListQuery): Promise<ListResult>;
  deletionStatus(recordId: string): Promise<DeletionReceipt>;
}
