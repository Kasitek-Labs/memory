// Core package entry point. No database driver or platform server is imported here.
export const MEMORY_PACKAGE_NAME = "@kasitek/memory" as const;

export * from "./contracts/index.js";
export * from "./validation/canonical.js";
export * from "./validation/validate.js";
export * from "./categories/registry.js";
export * from "./retrieval/text.js";
export * from "./retrieval/ranking.js";
export * from "./retrieval/embedding-policy.js";
export * from "./adapters/in-memory.js";
export * from "./lifecycle/transitions.js";
export * from "./client/memory-client.js";
export * from "./restore/journal.js";
