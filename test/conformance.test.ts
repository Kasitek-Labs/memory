import { createInMemoryMemoryStore } from "../src/index.js";
import { describeMemoryStoreConformance } from "./support/conformance.js";

describeMemoryStoreConformance({
  name: "InMemoryMemoryStore",
  createStore: () => createInMemoryMemoryStore(),
});
