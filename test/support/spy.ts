import type { MemoryStore } from "../../src/contracts/index.js";

export interface SpyStore {
  readonly store: MemoryStore;
  readonly calls: string[];
  count(method: string): number;
  total(): number;
}

export function createSpyStore(inner: MemoryStore): SpyStore {
  const calls: string[] = [];
  const wrap = <K extends keyof MemoryStore>(method: K): MemoryStore[K] => {
    const fn = inner[method];
    if (typeof fn !== "function") return fn;
    return (async (...args: unknown[]) => {
      calls.push(String(method));
      return (fn as (...input: unknown[]) => unknown).apply(inner, args);
    }) as MemoryStore[K];
  };
  const store: MemoryStore = {
    remember: wrap("remember"),
    correct: wrap("correct"),
    forget: wrap("forget"),
    inspect: wrap("inspect"),
    list: wrap("list"),
    queryCandidates: wrap("queryCandidates"),
    deletionStatus: wrap("deletionStatus"),
    ...(inner.sweep ? { sweep: wrap("sweep") } : {}),
  };
  return {
    store,
    calls,
    count(method: string) {
      return calls.filter((call) => call === method).length;
    },
    total() {
      return calls.length;
    },
  };
}
