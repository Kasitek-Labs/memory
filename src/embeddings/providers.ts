import type {
  EmbeddingCallOptions,
  EmbeddingProvider,
  EmbeddingVector,
} from "../contracts/embeddings.js";
import { MemoryRetrievalError, MemoryValidationError } from "../contracts/errors.js";
import {
  validateEmbeddingCapabilities,
  validateEmbeddingValues,
} from "./identity.js";

type FetchLike = typeof fetch;

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MemoryValidationError("Invalid embedding options", [
      `${label}: must be a non-blank string`,
    ]);
  }
  return value;
}

function requireDimensions(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "dimensions: must be a positive integer",
    ]);
  }
  return value;
}

function combineSignal(signal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (timeoutMs !== undefined && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

function mapFetchError(error: unknown): MemoryRetrievalError {
  if (error instanceof MemoryRetrievalError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    return new MemoryRetrievalError("timeout", "Embedding provider request timed out");
  }
  return new MemoryRetrievalError("provider_unavailable", "Embedding provider request failed");
}

async function postJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal | undefined,
  label: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throw mapFetchError(error);
  }
  if (!response.ok) {
    const retryable = response.status >= 500 || response.status === 429;
    throw new MemoryRetrievalError(
      "provider_unavailable",
      `${label} request failed with HTTP ${response.status}`,
      retryable,
    );
  }
  try {
    return await response.json();
  } catch {
    throw new MemoryRetrievalError("malformed_vector", `${label} returned malformed JSON`, false);
  }
}

function validateBatch(texts: unknown): readonly string[] {
  if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) {
    throw new MemoryValidationError("Invalid embedding input", [
      "texts: must be an array of strings",
    ]);
  }
  return texts as string[];
}

async function encodeBatches(
  texts: readonly string[],
  maxBatchSize: number,
  encodeBatch: (batch: readonly string[], signal?: AbortSignal) => Promise<readonly EmbeddingVector[]>,
  options?: EmbeddingCallOptions,
): Promise<readonly EmbeddingVector[]> {
  const result: EmbeddingVector[] = [];
  for (let start = 0; start < texts.length; start += maxBatchSize) {
    const batch = texts.slice(start, start + maxBatchSize);
    const vectors = await encodeBatch(batch, options?.signal);
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new MemoryRetrievalError(
        "malformed_vector",
        "Embedding provider returned the wrong number of vectors",
      );
    }
    result.push(...vectors);
  }
  return result;
}

export interface OpenAICompatibleEmbeddingOptions {
  readonly id?: string;
  readonly providerName?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly modelVersion?: string;
  readonly dimensions: number;
  readonly remote?: boolean;
  readonly maxBatchSize?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly headers?: Readonly<Record<string, string>>;
}

export function createOpenAICompatibleEmbeddingProvider(
  options: OpenAICompatibleEmbeddingOptions,
): EmbeddingProvider {
  const model = requireString(options.model, "model");
  const dimensions = requireDimensions(options.dimensions);
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const maxBatchSize = options.maxBatchSize ?? 32;
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "maxBatchSize: must be a positive integer",
    ]);
  }
  const fetchImpl = options.fetch ?? fetch;
  const provider = options.providerName ?? "openai-compatible";
  const capabilities = validateEmbeddingCapabilities({
    provider,
    model,
    modelVersion: options.modelVersion ?? model,
    dimensions,
    remote: options.remote ?? true,
    supportsQuery: true,
    supportsDocuments: true,
    maxBatchSize,
  });
  const encodeBatch = async (
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly EmbeddingVector[]> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    const payload = (await postJson(
      fetchImpl,
      `${baseUrl}/embeddings`,
      headers,
      { model, input: texts, encoding_format: "float" },
      combineSignal(signal, options.timeoutMs),
      "OpenAI-compatible embeddings",
    )) as { data?: unknown };
    if (!Array.isArray(payload?.data) || payload.data.length !== texts.length) {
      throw new MemoryRetrievalError("malformed_vector", "Embedding response is malformed");
    }
    const embeddings = new Array<EmbeddingVector>(texts.length);
    const hasIndex = payload.data.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { index?: unknown }).index === "number",
    );
    for (let index = 0; index < payload.data.length; index += 1) {
      const item = payload.data[index] as { index?: number; embedding?: unknown };
      const target = hasIndex ? Number(item.index) : index;
      if (
        !Number.isSafeInteger(target) ||
        target < 0 ||
        target >= texts.length ||
        embeddings[target] !== undefined
      ) {
        throw new MemoryRetrievalError("malformed_vector", "Embedding response index is invalid");
      }
      embeddings[target] = validateEmbeddingValues(item.embedding, dimensions, "embedding");
    }
    return embeddings;
  };
  return {
    id: options.id ?? `${provider}:${model}`,
    capabilities,
    async encodeQuery(text: string, callOptions?: EmbeddingCallOptions) {
      const [vector] = await encodeBatches([text], maxBatchSize, encodeBatch, callOptions);
      if (!vector) throw new MemoryRetrievalError("malformed_vector", "Missing query embedding");
      return vector;
    },
    async encodeDocuments(texts: readonly string[], callOptions?: EmbeddingCallOptions) {
      return encodeBatches(validateBatch(texts), maxBatchSize, encodeBatch, callOptions);
    },
  };
}

export interface GoogleGeminiEmbeddingOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly modelVersion?: string;
  readonly dimensions: number;
  readonly baseUrl?: string;
  readonly remote?: boolean;
  readonly maxBatchSize?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly taskType?: "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT" | "SEMANTIC_SIMILARITY";
  readonly outputDimensionality?: number;
}

export function createGoogleGeminiEmbeddingProvider(
  options: GoogleGeminiEmbeddingOptions,
): EmbeddingProvider {
  const model = requireString(options.model, "model");
  const apiKey = requireString(options.apiKey, "apiKey");
  const dimensions = requireDimensions(options.dimensions);
  const baseUrl = (
    options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const maxBatchSize = options.maxBatchSize ?? 100;
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "maxBatchSize: must be a positive integer",
    ]);
  }
  const fetchImpl = options.fetch ?? fetch;
  const capabilities = validateEmbeddingCapabilities({
    provider: "google",
    model,
    modelVersion: options.modelVersion ?? model,
    dimensions,
    remote: options.remote ?? true,
    supportsQuery: true,
    supportsDocuments: true,
    maxBatchSize,
  });
  const encodeBatch = async (
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly EmbeddingVector[]> => {
    const requests = texts.map((text) => ({
      model: `models/${model}`,
      content: { parts: [{ text }] },
      ...(options.taskType ? { taskType: options.taskType } : {}),
      ...(options.outputDimensionality !== undefined
        ? { outputDimensionality: options.outputDimensionality }
        : {}),
    }));
    const payload = (await postJson(
      fetchImpl,
      `${baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents`,
      { "x-goog-api-key": apiKey },
      { requests },
      combineSignal(signal, options.timeoutMs),
      "Google embeddings",
    )) as { embeddings?: unknown };
    if (!Array.isArray(payload?.embeddings) || payload.embeddings.length !== texts.length) {
      throw new MemoryRetrievalError("malformed_vector", "Embedding response is malformed");
    }
    return payload.embeddings.map((item, index) => {
      const values = (item as { values?: unknown })?.values;
      return validateEmbeddingValues(values, dimensions, `embeddings[${index}]`);
    });
  };
  return {
    id: `google:${model}`,
    capabilities,
    async encodeQuery(text: string, callOptions?: EmbeddingCallOptions) {
      const [vector] = await encodeBatches([text], maxBatchSize, encodeBatch, callOptions);
      if (!vector) throw new MemoryRetrievalError("malformed_vector", "Missing query embedding");
      return vector;
    },
    async encodeDocuments(texts: readonly string[], callOptions?: EmbeddingCallOptions) {
      return encodeBatches(validateBatch(texts), maxBatchSize, encodeBatch, callOptions);
    },
  };
}

export interface OllamaEmbeddingOptions {
  readonly baseUrl?: string;
  readonly model: string;
  readonly modelVersion?: string;
  readonly dimensions: number;
  readonly remote?: boolean;
  readonly maxBatchSize?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
}

export function createOllamaEmbeddingProvider(
  options: OllamaEmbeddingOptions,
): EmbeddingProvider {
  const model = requireString(options.model, "model");
  const dimensions = requireDimensions(options.dimensions);
  const baseUrl = (options.baseUrl ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const maxBatchSize = options.maxBatchSize ?? 64;
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new MemoryValidationError("Invalid embedding options", [
      "maxBatchSize: must be a positive integer",
    ]);
  }
  const fetchImpl = options.fetch ?? fetch;
  const capabilities = validateEmbeddingCapabilities({
    provider: "ollama",
    model,
    modelVersion: options.modelVersion ?? model,
    dimensions,
    remote: options.remote ?? false,
    supportsQuery: true,
    supportsDocuments: true,
    maxBatchSize,
  });
  const encodeBatch = async (
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly EmbeddingVector[]> => {
    const payload = (await postJson(
      fetchImpl,
      `${baseUrl}/api/embed`,
      {},
      { model, input: texts },
      combineSignal(signal, options.timeoutMs),
      "Ollama embeddings",
    )) as { embeddings?: unknown };
    if (!Array.isArray(payload?.embeddings) || payload.embeddings.length !== texts.length) {
      throw new MemoryRetrievalError("malformed_vector", "Embedding response is malformed");
    }
    return payload.embeddings.map((values, index) =>
      validateEmbeddingValues(values, dimensions, `embeddings[${index}]`),
    );
  };
  return {
    id: `ollama:${model}`,
    capabilities,
    async encodeQuery(text: string, callOptions?: EmbeddingCallOptions) {
      const [vector] = await encodeBatches([text], maxBatchSize, encodeBatch, callOptions);
      if (!vector) throw new MemoryRetrievalError("malformed_vector", "Missing query embedding");
      return vector;
    },
    async encodeDocuments(texts: readonly string[], callOptions?: EmbeddingCallOptions) {
      return encodeBatches(validateBatch(texts), maxBatchSize, encodeBatch, callOptions);
    },
  };
}
