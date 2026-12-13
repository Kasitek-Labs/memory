# KasiTek Memory

Embeddable memory infrastructure for AI applications. Applications should control what agents remember across sessions, who can recall it, and when it should be corrected or forgotten.

**Status** — Initial design. This repository contains the project scope and license. No installable package or server has been released.

## First milestone

A customer asks a scheduling assistant to remember a preference for Thursday mornings. A new session can retrieve that preference. If the customer changes it, future requests use the correction. If the customer removes it, recall stops returning it.

The first implementation should demonstrate that flow with explicit writes, scoped reads, correction, expiry and deletion. It should distinguish the caller from the subject of each memory, track sources and handle retries without duplicates. In-memory and PostgreSQL adapters should pass the same tests for isolation between tenants and users.

## Integration

The planned TypeScript library, `@kasitek/memory`, should work inside an application without a separate service. An adapter will connect it to the [KasiTek Runtime](https://github.com/Kasitek-Labs/runtime) memory interface. [KasiTek Agents](https://github.com/Kasitek-Labs/agents) will manage configuration, access and the operator experience through its public APIs.

Applications remain authoritative for business records and permissions. A remembered scheduling preference can help select a time. Booking the appointment still requires a live availability check and authorization.

## License

[MIT](LICENSE)
