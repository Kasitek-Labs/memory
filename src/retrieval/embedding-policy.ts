import { createHash } from "node:crypto";
import { MemoryRetrievalError } from "../contracts/errors.js";
import type {
  EmbeddingCapabilities,
  EmbeddingProvider,
  EmbeddingVector,
  VectorIndexIdentity,
} from "../contracts/embeddings.js";
import { canonicalJson } from "../validation/canonical.js";

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

export function validateEmbeddingCapabilities(value: unknown): EmbeddingCapabilities {
  if (typeof value !== "object" || value === null) {
    throw new MemoryRetrievalError("malformed_vector", "Invalid embedding capabilities");
  }
  const raw = value as Record<string, unknown>;
  if (
    !nonBlank(raw.provider) ||
    !nonBlank(raw.model) ||
    !nonBlank(raw.modelVersion) ||
    typeof raw.dimensions !== "number" ||
    !Number.isSafeInteger(raw.dimensions) ||
    raw.dimensions < 1 ||
    typeof raw.remote !== "boolean" ||
    typeof raw.supportsQuery !== "boolean" ||
    typeof raw.supportsDocuments !== "boolean" ||
    typeof raw.maxBatchSize !== "number" ||
    !Number.isSafeInteger(raw.maxBatchSize) ||
    raw.maxBatchSize < 1
  ) {
    throw new MemoryRetrievalError("malformed_vector", "Invalid embedding capabilities");
  }
  return {
    provider: raw.provider,
    model: raw.model,
    modelVersion: raw.modelVersion,
    dimensions: raw.dimensions,
    remote: raw.remote,
    supportsQuery: raw.supportsQuery,
    supportsDocuments: raw.supportsDocuments,
    maxBatchSize: raw.maxBatchSize,
  };
}

export function validateEmbeddingValues(
  values: unknown,
  dimensions: number,
  label = "embedding",
): EmbeddingVector {
  if (!Array.isArray(values) || values.length !== dimensions) {
    throw new MemoryRetrievalError(
      "malformed_vector",
      `${label}: expected ${dimensions} finite dimensions`,
    );
  }
  let nonZero = false;
  for (const item of values) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new MemoryRetrievalError(
        "malformed_vector",
        `${label}: expected finite numeric values`,
      );
    }
    if (item !== 0) nonZero = true;
  }
  if (!nonZero) {
    throw new MemoryRetrievalError("malformed_vector", `${label}: must not be a zero vector`);
  }
  return { values: [...(values as number[])], dimensions };
}

export function createVectorIndexIdentity(
  provider: EmbeddingProvider,
  fieldPolicyVersion: string,
): VectorIndexIdentity {
  const capabilities = validateEmbeddingCapabilities(provider.capabilities);
  if (!nonBlank(fieldPolicyVersion)) {
    throw new MemoryRetrievalError("identity_mismatch", "fieldPolicyVersion is required");
  }
  return {
    provider: capabilities.provider,
    model: capabilities.model,
    modelVersion: capabilities.modelVersion,
    dimensions: capabilities.dimensions,
    fieldPolicyVersion,
  };
}

export function assertProviderMatchesIndex(
  provider: EmbeddingProvider,
  index: VectorIndexIdentity,
): void {
  const capabilities = validateEmbeddingCapabilities(provider.capabilities);
  if (
    capabilities.provider !== index.provider ||
    capabilities.model !== index.model ||
    capabilities.modelVersion !== index.modelVersion ||
    capabilities.dimensions !== index.dimensions
  ) {
    throw new MemoryRetrievalError(
      "identity_mismatch",
      "Embedding provider capabilities do not match the configured index identity",
    );
  }
  if (!nonBlank(index.fieldPolicyVersion)) {
    throw new MemoryRetrievalError("identity_mismatch", "Index field policy version is required");
  }
}

export function vectorIndexId(identity: VectorIndexIdentity): string {
  if (
    !nonBlank(identity.provider) ||
    !nonBlank(identity.model) ||
    !nonBlank(identity.modelVersion) ||
    !Number.isSafeInteger(identity.dimensions) ||
    identity.dimensions < 1 ||
    !nonBlank(identity.fieldPolicyVersion)
  ) {
    throw new MemoryRetrievalError("identity_mismatch", "Invalid vector index identity");
  }
  const digest = createHash("sha256")
    .update(
      canonicalJson([
        identity.provider,
        identity.model,
        identity.modelVersion,
        identity.dimensions,
        identity.fieldPolicyVersion,
      ]),
    )
    .digest("hex");
  return `vec_${digest.slice(0, 32)}`;
}
