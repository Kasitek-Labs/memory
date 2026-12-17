import { describe, expect, it } from "vitest";
import {
  MemoryRetrievalError,
  MemoryValidationError,
} from "../src/index.js";
import type { EmbeddingProvider } from "../src/index.js";
import {
  assertProviderMatchesIndex,
  createDeterministicEmbeddingProvider,
  createGoogleGeminiEmbeddingProvider,
  createOllamaEmbeddingProvider,
  createOpenAICompatibleEmbeddingProvider,
  createVectorIndexIdentity,
  validateEmbeddingCapabilities,
  vectorIndexId,
} from "../src/embeddings/index.js";

function cosine(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! ** 2;
    rightNorm += right[index]! ** 2;
  }
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("MEM-35 embedding interfaces and providers", () => {
  it("validates capabilities and derives stable vector index identities", () => {
    const provider = createDeterministicEmbeddingProvider({ dimensions: 8 });
    expect(validateEmbeddingCapabilities(provider.capabilities).dimensions).toBe(8);
    const identity = createVectorIndexIdentity(provider, "fields-v1");
    expect(identity).toEqual({
      provider: "deterministic",
      model: "deterministic-v1",
      modelVersion: "1",
      dimensions: 8,
      fieldPolicyVersion: "fields-v1",
    });
    expect(vectorIndexId(identity)).toMatch(/^vec_[a-f0-9]{32}$/);
    expect(vectorIndexId(identity)).toBe(vectorIndexId({ ...identity }));
    expect(() => assertProviderMatchesIndex(provider, { ...identity, dimensions: 4 })).toThrow(
      MemoryRetrievalError,
    );
    expect(() =>
      createDeterministicEmbeddingProvider({ dimensions: 0 }),
    ).toThrow(MemoryValidationError);
  });

  it("produces deterministic normalized vectors and concept-aware paraphrase similarity", async () => {
    const provider = createDeterministicEmbeddingProvider({
      dimensions: 8,
      concepts: [
        ["meeting", "meetings", "appointment", "appointments", "discussion"],
        ["afternoon", "after lunch", "post-lunch", "later in the day"],
        ["morning", "before noon", "early"],
      ],
    });
    const first = await provider.encodeQuery("Would an afternoon appointment suit me?");
    const second = await provider.encodeQuery("Would an afternoon appointment suit me?");
    expect(first).toEqual(second);
    expect(first.dimensions).toBe(8);
    expect(Math.sqrt(first.values.reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 5);
    const docs = await provider.encodeDocuments([
      "I prefer meetings after lunch",
      "I prefer meetings in the morning",
      "Please send the invoice by email",
    ]);
    expect(docs).toHaveLength(3);
    const lunch = cosine(first.values, docs[0]!.values);
    const morning = cosine(first.values, docs[1]!.values);
    const unrelated = cosine(first.values, docs[2]!.values);
    expect(lunch).toBeGreaterThan(morning);
    expect(lunch).toBeGreaterThan(unrelated);
  });

  it("supports the OpenAI-compatible protocol with batching, headers and error mapping", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body,
      });
      const inputs: string[] = body.input;
      return jsonResponse({
        data: inputs.map((_, index) => ({
          index,
          embedding: Array.from({ length: 4 }, (_, dim) => (index + 1) / (dim + 1)),
        })),
      });
    }) as typeof fetch;
    const provider = createOpenAICompatibleEmbeddingProvider({
      baseUrl: "http://llm.local/v1/",
      apiKey: "test-key",
      model: "text-embedding-3-small",
      modelVersion: "2026-01",
      dimensions: 4,
      maxBatchSize: 2,
      fetch: fetchStub,
      id: "openai-test",
    });
    expect(provider.capabilities).toMatchObject({
      provider: "openai-compatible",
      model: "text-embedding-3-small",
      modelVersion: "2026-01",
      dimensions: 4,
      remote: true,
      maxBatchSize: 2,
    });
    const query = await provider.encodeQuery("afternoon");
    expect(query).toMatchObject({ dimensions: 4 });
    const docs = await provider.encodeDocuments(["one", "two", "three"]);
    expect(docs).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe("http://llm.local/v1/embeddings");
    expect(calls[0]?.headers.Authorization).toBe("Bearer test-key");
    expect(calls[0]?.body.model).toBe("text-embedding-3-small");
    expect(calls[0]?.body.input).toEqual(["afternoon"]);
    expect(calls[1]?.body.input).toEqual(["one", "two"]);
    expect(calls[2]?.body.input).toEqual(["three"]);
  });

  it("rejects malformed provider vectors, HTTP errors and timeouts with typed errors", async () => {
    const malformed = createOpenAICompatibleEmbeddingProvider({
      model: "embed",
      dimensions: 3,
      fetch: (async () =>
        jsonResponse({ data: [{ index: 0, embedding: [1, "bad", 3] }] })) as typeof fetch,
    });
    await expect(malformed.encodeQuery("x")).rejects.toMatchObject({
      code: "retrieval_error",
      reason: "malformed_vector",
    });
    const serverError = createOpenAICompatibleEmbeddingProvider({
      model: "embed",
      dimensions: 3,
      fetch: (async () => jsonResponse({ error: "secret provider body" }, 503)) as typeof fetch,
    });
    const error = await serverError.encodeQuery("x").catch((caught) => caught);
    expect(error).toBeInstanceOf(MemoryRetrievalError);
    expect((error as MemoryRetrievalError).reason).toBe("provider_unavailable");
    expect((error as Error).message).not.toContain("secret provider body");

    const hanging = createOllamaEmbeddingProvider({
      model: "embed",
      dimensions: 2,
      timeoutMs: 10,
      fetch: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        })) as typeof fetch,
    });
    await expect(hanging.encodeQuery("x")).rejects.toMatchObject({
      reason: "timeout",
    });
  });

  it("supports Google Gemini and Ollama native protocols with separate query/document calls", async () => {
    const googleCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const google = createGoogleGeminiEmbeddingProvider({
      apiKey: "google-key",
      model: "gemini-embedding-001",
      modelVersion: "v1",
      dimensions: 3,
      outputDimensionality: 3,
      taskType: "SEMANTIC_SIMILARITY",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        googleCalls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body,
        });
        return jsonResponse({
          embeddings: body.requests.map(() => ({ values: [1, 0, 0.5] })),
        });
      }) as typeof fetch,
    });
    expect(await google.encodeQuery("hello")).toMatchObject({ values: [1, 0, 0.5] });
    expect(await google.encodeDocuments(["a", "b"])).toHaveLength(2);
    expect(googleCalls[0]?.url).toContain(
      "/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(googleCalls[0]?.headers["x-goog-api-key"]).toBe("google-key");
    expect(googleCalls[0]?.body.requests[0].outputDimensionality).toBe(3);
    expect(googleCalls[0]?.body.requests[0].taskType).toBe("SEMANTIC_SIMILARITY");

    const ollamaCalls: Array<{ url: string; body: any }> = [];
    const ollama = createOllamaEmbeddingProvider({
      baseUrl: "http://127.0.0.1:11435/",
      model: "nomic-embed-text",
      modelVersion: "latest",
      dimensions: 2,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        ollamaCalls.push({ url: String(url), body });
        return jsonResponse({ embeddings: body.input.map(() => [0.5, 0.5]) });
      }) as typeof fetch,
    });
    expect(ollama.capabilities.remote).toBe(false);
    expect(await ollama.encodeDocuments(["a", "b"])).toHaveLength(2);
    expect(ollamaCalls[0]?.url).toBe("http://127.0.0.1:11435/api/embed");
    expect(ollamaCalls[0]?.body).toEqual({ model: "nomic-embed-text", input: ["a", "b"] });
    expect(() =>
      createGoogleGeminiEmbeddingProvider({
        apiKey: "",
        model: "gemini-embedding-001",
        dimensions: 3,
      }),
    ).toThrow(MemoryValidationError);
  });

  it("separates query and document encoding interfaces and validates document batches", async () => {
    const provider: EmbeddingProvider = createDeterministicEmbeddingProvider({ dimensions: 4 });
    expect(typeof provider.encodeQuery).toBe("function");
    expect(typeof provider.encodeDocuments).toBe("function");
    await expect(provider.encodeDocuments("not-an-array" as never)).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
  });
});
