import type { AuthorizedScope, MemoryStore, SearchableFieldPolicy } from "./store.js";
import type { MemoryRecord } from "./types.js";

export interface EmbeddingCapabilities {
  readonly provider: string;
  readonly model: string;
  readonly modelVersion: string;
  readonly dimensions: number;
  readonly remote: boolean;
  readonly supportsQuery: boolean;
  readonly supportsDocuments: boolean;
  readonly maxBatchSize: number;
}

export interface EmbeddingCallOptions {
  readonly signal?: AbortSignal;
}

export interface EmbeddingVector {
  readonly values: readonly number[];
  readonly dimensions: number;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly capabilities: EmbeddingCapabilities;
  encodeQuery(text: string, options?: EmbeddingCallOptions): Promise<EmbeddingVector>;
  encodeDocuments(
    texts: readonly string[],
    options?: EmbeddingCallOptions,
  ): Promise<readonly EmbeddingVector[]>;
}

export interface EmbeddingDocumentPolicy {
  readonly version: string;
  readonly searchableFields: SearchableFieldPolicy;
}

export interface VectorIndexIdentity {
  readonly provider: string;
  readonly model: string;
  readonly modelVersion: string;
  readonly dimensions: number;
  readonly fieldPolicyVersion: string;
}

export type RetrievalMode = "exact" | "lexical" | "semantic" | "hybrid";
export type RetrievalFallback = "none" | "lexical";

export interface RetrievalBinding {
  readonly provider: EmbeddingProvider;
  readonly fieldPolicyVersion: string;
  readonly index?: VectorIndexIdentity;
  readonly allowRemoteQueryText?: boolean;
  readonly timeoutMs?: number;
  readonly minSimilarity?: number;
  readonly fallback?: RetrievalFallback;
}

export type DegradedRetrievalCode =
  | "provider_unavailable"
  | "timeout"
  | "aborted"
  | "malformed_vector"
  | "egress_denied"
  | "index_unavailable";

export interface DegradedRetrievalReason {
  readonly code: DegradedRetrievalCode;
  readonly fallback: "lexical";
}

export interface SemanticCandidate {
  readonly record: MemoryRecord;
  readonly similarity: number;
}

export interface ScopedSemanticQueryRequest {
  readonly authorized: AuthorizedScope;
  readonly now: string;
  readonly index: VectorIndexIdentity;
  readonly queryVector: readonly number[];
  readonly limit: number;
  readonly minSimilarity: number;
}

export interface SemanticCandidateResult {
  readonly candidates: readonly SemanticCandidate[];
  readonly truncated: boolean;
}

export interface SemanticMemoryStore extends MemoryStore {
  querySemanticCandidates(
    request: ScopedSemanticQueryRequest,
  ): Promise<SemanticCandidateResult>;
}
