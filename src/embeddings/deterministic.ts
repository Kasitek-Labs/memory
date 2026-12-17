import type {
  EmbeddingCallOptions,
  EmbeddingProvider,
  EmbeddingVector,
} from "../contracts/embeddings.js";
import { MemoryValidationError } from "../contracts/errors.js";
import { normalizeText, tokenizeText } from "../retrieval/text.js";
import { validateEmbeddingValues } from "./identity.js";

export interface DeterministicEmbeddingOptions {
  readonly dimensions?: number;
  readonly model?: string;
  readonly modelVersion?: string;
  readonly remote?: boolean;
  readonly maxBatchSize?: number;
  /** Groups of related words/phrases mapped to the same semantic dimension. */
  readonly concepts?: readonly (readonly string[])[];
}

function hashToken(token: string, dimensions: number): number {
  let hash = 2166136261;
  for (const char of token) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % dimensions;
}

function vectorFor(
  text: string,
  dimensions: number,
  concepts: readonly (readonly string[])[],
): number[] {
  const values = new Array<number>(dimensions).fill(0);
  const normalized = normalizeText(text);
  for (const token of tokenizeText(text)) {
    values[hashToken(token, dimensions)]! += 1;
  }
  concepts.forEach((group, groupIndex) => {
    const dimension = groupIndex % dimensions;
    let hits = 0;
    for (const phrase of group) {
      const normalizedPhrase = normalizeText(phrase.trim());
      if (normalizedPhrase.length > 0 && normalized.includes(normalizedPhrase)) hits += 1;
    }
    if (hits > 0) values[dimension]! += 4 * hits;
  });
  let norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    values[0] = 1;
    norm = 1;
  }
  return values.map((value) => value / norm);
}

export function createDeterministicEmbeddingProvider(
  options: DeterministicEmbeddingOptions = {},
): EmbeddingProvider {
  const dimensions = options.dimensions ?? 16;
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "dimensions: must be a positive integer",
    ]);
  }
  const maxBatchSize = options.maxBatchSize ?? 64;
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "maxBatchSize: must be a positive integer",
    ]);
  }
  const model = options.model ?? "deterministic-v1";
  const modelVersion = options.modelVersion ?? "1";
  const concepts = options.concepts ?? [];
  const encode = (text: string): EmbeddingVector => {
    if (typeof text !== "string") {
      throw new MemoryValidationError("Invalid embedding input", ["text: must be a string"]);
    }
    return validateEmbeddingValues(
      vectorFor(text, dimensions, concepts),
      dimensions,
      "deterministic embedding",
    );
  };
  return {
    id: `deterministic:${model}`,
    capabilities: {
      provider: "deterministic",
      model,
      modelVersion,
      dimensions,
      remote: options.remote ?? false,
      supportsQuery: true,
      supportsDocuments: true,
      maxBatchSize,
    },
    async encodeQuery(
      text: string,
      _options?: EmbeddingCallOptions,
    ): Promise<EmbeddingVector> {
      return encode(text);
    },
    async encodeDocuments(
      texts: readonly string[],
      _options?: EmbeddingCallOptions,
    ): Promise<readonly EmbeddingVector[]> {
      if (!Array.isArray(texts)) {
        throw new MemoryValidationError("Invalid embedding input", [
          "texts: must be an array",
        ]);
      }
      return texts.map((text) => encode(text));
    },
  };
}
