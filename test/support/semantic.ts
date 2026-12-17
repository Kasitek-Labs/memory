import type {
  CandidateResult,
  CleanupReport,
  CleanupSweepRequest,
  DeletionReceipt,
  EmbeddingCallOptions,
  EmbeddingProvider,
  MemoryReceipt,
  MemoryRecord,
  MemoryStore,
  ScopedCorrectRequest,
  ScopedDeletionStatusRequest,
  ScopedForgetRequest,
  ScopedInspectRequest,
  ScopedListRequest,
  ScopedRecallRequest,
  ScopedRememberRequest,
  ScopedSemanticQueryRequest,
  SemanticCandidateResult,
  SemanticMemoryStore,
} from "../../src/index.js";
import { createInMemoryMemoryStore } from "../../src/index.js";

export function cosineSimilarity(
  left: readonly number[],
  right: readonly number[],
): number {
  if (left.length !== right.length || left.length === 0) {
    throw new Error("Vectors must have matching non-zero dimensions");
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! ** 2;
    rightNorm += right[index]! ** 2;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/**
 * Deterministic test store: wraps the reference adapter for live records and
 * computes cosine similarity from test-controlled vectors. Candidate overrides
 * let security tests inject stale, expired or unauthorized matches.
 */
export class SemanticTestStore implements SemanticMemoryStore {
  readonly inner: MemoryStore;
  readonly vectors = new Map<string, readonly number[]>();
  semanticQueries = 0;
  overrideCandidates?: (
    request: ScopedSemanticQueryRequest,
  ) => Promise<SemanticCandidateResult> | SemanticCandidateResult;

  constructor(inner: MemoryStore = createInMemoryMemoryStore()) {
    this.inner = inner;
  }

  setVector(recordId: string, vector: readonly number[]): void {
    this.vectors.set(recordId, [...vector]);
  }

  remember(request: ScopedRememberRequest): Promise<MemoryReceipt> {
    return this.inner.remember(request);
  }
  correct(request: ScopedCorrectRequest): Promise<MemoryReceipt> {
    return this.inner.correct(request);
  }
  forget(request: ScopedForgetRequest): Promise<DeletionReceipt> {
    return this.inner.forget(request);
  }
  inspect(request: ScopedInspectRequest): Promise<MemoryRecord | undefined> {
    return this.inner.inspect(request);
  }
  list(request: ScopedListRequest): Promise<CandidateResult> {
    return this.inner.list(request);
  }
  queryCandidates(request: ScopedRecallRequest): Promise<CandidateResult> {
    return this.inner.queryCandidates(request);
  }
  deletionStatus(request: ScopedDeletionStatusRequest): Promise<DeletionReceipt | undefined> {
    return this.inner.deletionStatus(request);
  }
  sweep(request: CleanupSweepRequest): Promise<CleanupReport> {
    if (typeof this.inner.sweep !== "function") {
      throw new Error("Inner store does not support sweep");
    }
    return this.inner.sweep(request);
  }

  async querySemanticCandidates(
    request: ScopedSemanticQueryRequest,
  ): Promise<SemanticCandidateResult> {
    this.semanticQueries += 1;
    if (this.overrideCandidates) return this.overrideCandidates(request);
    const listed = await this.inner.list({
      authorized: { ...request.authorized, operation: "list" },
      now: request.now,
      candidateLimit: 1000,
    });
    const candidates: Array<{ record: MemoryRecord; similarity: number }> = [];
    for (const record of listed.records) {
      const vector = this.vectors.get(record.id);
      if (!vector) continue;
      const similarity = cosineSimilarity(request.queryVector, vector);
      if (!Number.isFinite(similarity) || similarity < request.minSimilarity) continue;
      candidates.push({ record, similarity });
    }
    candidates.sort((left, right) => {
      if (left.similarity !== right.similarity) return right.similarity - left.similarity;
      const leftTime = Date.parse(left.record.recordedAt);
      const rightTime = Date.parse(right.record.recordedAt);
      if (leftTime !== rightTime) return rightTime - leftTime;
      return left.record.id < right.record.id
        ? -1
        : left.record.id > right.record.id
          ? 1
          : 0;
    });
    return {
      candidates: candidates.slice(0, request.limit),
      truncated: candidates.length > request.limit || listed.truncated,
    };
  }
}

export interface RecordingEmbeddingProvider {
  readonly provider: EmbeddingProvider;
  readonly queryCalls: string[];
  readonly documentCalls: string[][];
  queryImpl?: (
    text: string,
    options?: EmbeddingCallOptions,
  ) => Promise<{ readonly values: readonly number[]; readonly dimensions: number }>;
}

export function createRecordingProvider(
  base: EmbeddingProvider,
  overrides: { readonly capabilities?: Partial<EmbeddingProvider["capabilities"]> } = {},
): RecordingEmbeddingProvider {
  const recording: RecordingEmbeddingProvider = {
    provider: {
      id: base.id,
      capabilities: { ...base.capabilities, ...(overrides.capabilities ?? {}) },
      async encodeQuery(text, options) {
        recording.queryCalls.push(text);
        if (recording.queryImpl) return recording.queryImpl(text, options);
        return base.encodeQuery(text, options);
      },
      async encodeDocuments(texts, options) {
        recording.documentCalls.push([...texts]);
        return base.encodeDocuments(texts, options);
      },
    },
    queryCalls: [],
    documentCalls: [],
  };
  return recording;
}
