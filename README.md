# KasiTek Memory

Embeddable memory infrastructure for AI applications. Applications control what agents remember across sessions, who can recall it, and when it should be corrected or forgotten.

**Status** — Standalone reference implementation. This repository contains an unpublished TypeScript library with an in-memory reference adapter and deterministic tests. No package has been released to a registry, and there is no PostgreSQL adapter or managed integration yet.

## First milestone

A customer asks a scheduling assistant to remember a preference for Thursday mornings. Another authorized session recalls the preference. The customer changes it to Friday; future lexical recall for "morning" only sees Friday. The customer forgets it; recall and inspection stop returning it immediately. The reference adapter demonstrates the full flow with explicit writes, scoped reads, correction, expiry and deletion, and distinguishes callers, agents and subjects of each memory.

Applications remain authoritative for business records and permissions. A remembered scheduling preference can help select a time. Booking the appointment still requires a live availability check and authorization.

## Try the standalone example

Requires Node 24 and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm build
node examples/scheduling.mjs
pnpm verify
```

`node examples/scheduling.mjs` runs the Thursday → Friday → forget flow against the in-memory reference adapter with no network credentials or database. `pnpm verify` runs boundary checks, strict type checking, the build, tests and a packed-archive consumer check.

## Public API

The package exports contracts, category validation, retrieval helpers, the in-memory adapter and a subject-bound client factory:

```ts
import {
  createCategoryRegistry,
  createInMemoryMemoryStore,
  createMemoryClient,
} from "@kasitek/memory";
```

- `createCategoryRegistry()` registers immutable versioned value schemas and categories. Explicit values are validated before reaching an adapter.
- `createInMemoryMemoryStore()` is the deterministic reference adapter. It keeps atomic revisions, keyed operation receipts, deletion fences and resumable cleanup tasks.
- `createMemoryClient({ store, clock, categories, authorizer, identity })` binds a verified scope, actor and subject. Every operation asks the host-supplied authorizer for a bounded scope and passes that scope to the store. A caller cannot override the bound identity through filters.
- Results expose source references only when the authorizer grants `sourceVisible`. Forgotten or expired records are hidden immediately, even before cleanup runs.

Read [LICENSE](LICENSE) for the MIT license.
