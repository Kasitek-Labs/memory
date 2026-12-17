import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
let benchmark: typeof import("../benchmarks/retrieval-benchmark.mjs");

beforeAll(async () => {
  if (!existsSync(join(root, "dist", "index.js"))) {
    execFileSync("pnpm", ["build"], { cwd: root, stdio: "ignore" });
  }
  benchmark = await import("../benchmarks/retrieval-benchmark.mjs");
}, 120_000);

describe("MEM-28 reproducible retrieval benchmark", () => {
  it("generates identical datasets, queries and expected sets for the same seed", () => {
    const first = benchmark.generateBenchmarkDataset(20261217, 48);
    const second = benchmark.generateBenchmarkDataset(20261217, 48);
    const different = benchmark.generateBenchmarkDataset(20261218, 48);
    expect(second).toEqual(first);
    expect(different.digest).not.toBe(first.digest);
    expect(first.records).toHaveLength(48);
    expect(first.tenants.some((tenant: { id: string }) => tenant.id === "tenant-000")).toBe(true);
    expect(first.tenants.filter((tenant: { id: string }) => tenant.id !== "tenant-000").length).toBeGreaterThan(1);
    const high = first.tenants.find((tenant: { id: string }) => tenant.id === "tenant-000");
    expect(high.recordCount).toBeGreaterThan(48 / 3);

    const queriesOne = benchmark.generateBenchmarkQueries(first, 20261217, 12);
    const queriesTwo = benchmark.generateBenchmarkQueries(first, 20261217, 12);
    expect(queriesTwo).toEqual(queriesOne);
    expect(queriesOne.expectedSetsDigest).toBe(queriesTwo.expectedSetsDigest);
    expect(queriesOne.kindCounts).toEqual({ exact: 3, common: 3, rare: 3, miss: 3 });
    expect(queriesOne.emptyExpectedQueries).toBeGreaterThanOrEqual(3);
    const subjects = new Map(
      first.subjects.map((subject: { id: string; records: Array<{ logicalKey: string }> }) => [
        subject.id,
        subject,
      ]),
    );
    for (const query of queriesOne.queries) {
      const subject = subjects.get(query.subject.id) as
        | { tenantId: string; records: Array<{ logicalKey: string }> }
        | undefined;
      expect(subject).toBeDefined();
      expect(query.scope.tenantId).toBe(subject!.tenantId);
      const available = new Set(subject!.records.map((record) => record.logicalKey));
      for (const expected of query.expectedKeys) expect(available.has(expected)).toBe(true);
      if (query.kind === "miss") expect(query.expectedKeys).toEqual([]);
      if (query.kind === "exact") {
        expect(query.expectedKeys).toEqual(["appointment-preferences/preferred-slot"]);
      }
    }
  });

  it("defines smoke and baseline matrices with cold/warm, concurrency and scale separation", () => {
    const smoke = benchmark.resolveBenchmarkConfig("smoke");
    expect(smoke).toMatchObject({
      scales: [100],
      concurrency: [1, 2],
      warmupQueries: 2,
      measuredQueriesPerCell: 8,
      repeats: 1,
    });
    const baseline = benchmark.resolveBenchmarkConfig("baseline");
    expect(baseline).toMatchObject({
      scales: [1000, 10000, 100000],
      concurrency: [1, 16],
      warmupQueries: 100,
      measuredQueriesPerCell: 1000,
      repeats: 3,
      timeoutMs: 30000,
      poolSize: 4,
    });
    expect(baseline.modes).toEqual(["none", "exact", "lexical", "semantic", "hybrid"]);
    expect(baseline.adapters).toEqual(["memory", "sqlite", "postgres", "pgvector"]);
    const env = benchmark.hardwareConfiguration();
    expect(env).toMatchObject({
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
    expect(typeof env.cpuModel).toBe("string");
    expect(env.cpuCount).toBeGreaterThan(0);
  });

  it("runs a smoke dataset without external services and emits a reproducible manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "kasitek-memory-benchmark-test-"));
    try {
      const args = [
        "benchmarks/retrieval-benchmark.mjs",
        "--suite",
        "smoke",
        "--scale",
        "36",
        "--concurrency",
        "1,2",
        "--warmup",
        "1",
        "--queries",
        "4",
        "--repeats",
        "1",
        "--adapters",
        "memory,sqlite",
        "--modes",
        "none,exact,lexical,semantic,hybrid",
      ];
      const firstPath = join(dir, "first.json");
      const secondPath = join(dir, "second.json");
      execFileSync(process.execPath, [...args, "--out", firstPath], {
        cwd: root,
        stdio: "pipe",
      });
      execFileSync(process.execPath, [...args, "--out", secondPath], {
        cwd: root,
        stdio: "pipe",
      });
      const manifest = JSON.parse(readFileSync(firstPath, "utf8"));
      const repeated = JSON.parse(readFileSync(secondPath, "utf8"));
      expect(manifest).toMatchObject({
        schemaVersion: "1.0",
        kind: "memory-retrieval-benchmark",
        fixtureVersion: expect.stringContaining("memory-retrieval-paraphrase-v1"),
        suite: "smoke",
        seed: 20261217,
      });
      expect(manifest.config).toMatchObject({
        scales: [36],
        concurrency: [1, 2],
        warmupQueries: 1,
        measuredQueriesPerCell: 4,
        repeats: 1,
        poolSize: 4,
        adapters: ["memory", "sqlite"],
        modes: ["none", "exact", "lexical", "semantic", "hybrid"],
      });
      expect(manifest.environment).toMatchObject({
        platform: process.platform,
        arch: process.arch,
        cpuCount: expect.any(Number),
        totalMemoryBytes: expect.any(Number),
      });
      expect(manifest.datasets).toHaveLength(1);
      expect(manifest.datasets[0]).toMatchObject({
        scale: 36,
        recordCount: 36,
        queryCount: 4,
        kindCounts: { exact: 1, common: 1, rare: 1, miss: 1 },
      });
      expect(manifest.datasets[0].expectedSetsDigest).toBe(
        repeated.datasets[0].expectedSetsDigest,
      );
      expect(manifest.datasets[0].datasetDigest).toBe(repeated.datasets[0].datasetDigest);
      expect(manifest.datasets[0].queries).toEqual(repeated.datasets[0].queries);

      const result = (adapter: string, mode: string, concurrency: number) =>
        manifest.results.find(
          (cell: { adapter: string; mode: string; concurrency: number }) =>
            cell.adapter === adapter &&
            cell.mode === mode &&
            cell.concurrency === concurrency,
        );
      const noMemory = result("none", "none", 1);
      expect(noMemory.supported).toBe(true);
      expect(noMemory.quality.microRecall).toBe(0);
      expect(noMemory.denominators.returnedItems).toBe(0);
      expect(noMemory.denominators.expectedItems).toBeGreaterThan(0);
      expect(noMemory.quality.emptyExpectedAttempts).toBeGreaterThan(0);
      expect(noMemory.quality.emptyExpectedFalsePositives).toBe(0);

      for (const adapter of ["memory", "sqlite"]) {
        for (const concurrency of [1, 2]) {
          for (const mode of ["exact", "lexical"]) {
            const cell = result(adapter, mode, concurrency);
            expect(cell.supported).toBe(true);
            expect(cell.cold.samples).toBe(1);
            expect(cell.warm.samples).toBe(4);
            expect(cell.warm.failures).toBe(0);
            expect(cell.denominators.measuredAttempts).toBe(4);
            expect(cell.denominators.failedQueries).toBe(0);
            expect(cell.quality.microPrecision).toBe(1);
            expect(cell.quality.emptyExpectedFalsePositives).toBe(0);
            expect(cell.warm.latencyMs.p95).toBeGreaterThanOrEqual(0);
            expect(cell.tokens.totalEstimatedMemoryTokens).toBeGreaterThanOrEqual(0);
            expect(cell.failures).toEqual([]);
            if (mode === "lexical") {
              expect(cell.quality.microRecall).toBe(1);
            } else {
              expect(cell.quality.microRecall).toBeGreaterThan(0);
              expect(cell.quality.microRecall).toBeLessThan(1);
            }
          }
          for (const mode of ["semantic", "hybrid"]) {
            const cell = result(adapter, mode, concurrency);
            expect(cell.supported).toBe(false);
            expect(cell.reason).toMatch(/semantic/);
          }
        }
      }
      expect(manifest.plans.some((plan: { adapter: string; name: string }) => plan.adapter === "sqlite" && plan.name === "lexical-candidates")).toBe(true);
      expect(manifest.plans.some((plan: { adapter: string; name: string }) => plan.adapter === "memory")).toBe(true);
      expect(manifest.failures).toEqual([]);
      expect(manifest.summary.totalMeasuredAttempts).toBeGreaterThan(0);
      expect(manifest.summary.failedQueries).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
