import type {
  ActorRef,
  BoundMemory,
  MemoryCategoryRegistry,
  MemoryClock,
  MemoryStore,
  Scope,
  SubjectRef,
} from "../../src/index.js";
import {
  createInMemoryMemoryStore,
  createMemoryClient,
} from "../../src/index.js";
import { FakeClock } from "./clock.js";
import { TestAuthorizer, type TestRule } from "./authorizer.js";
import {
  actors,
  createFixtureRegistry,
  customerAppointmentRules,
  fixtureScope,
  identityFor,
  subjects,
} from "./fixtures.js";

export interface MemoryTestState {
  readonly clock: FakeClock;
  readonly registry: MemoryCategoryRegistry;
  readonly store: MemoryStore;
  readonly authorizer: TestAuthorizer;
  readonly client: BoundMemory;
}

export interface FixtureStateOptions {
  readonly createStore?: () => MemoryStore;
  readonly store?: MemoryStore;
  readonly clock?: FakeClock;
  readonly registry?: MemoryCategoryRegistry;
  readonly authorizer?: TestAuthorizer;
  readonly actor?: ActorRef;
  readonly subject?: SubjectRef;
  readonly scope?: Scope;
  readonly rules?: readonly TestRule[];
  readonly agentId?: string;
}

/** Builds one deterministic fixture state. Every call starts with empty state. */
export function createMemoryFixtureState(
  options: FixtureStateOptions = {},
): MemoryTestState {
  const clock = options.clock ?? new FakeClock("2026-12-13T09:00:00.000Z");
  const registry = options.registry ?? createFixtureRegistry();
  const store = options.store ?? (options.createStore ?? createInMemoryMemoryStore)();
  const actor = options.actor ?? actors.dispatch;
  const subject = options.subject ?? subjects.customer42;
  const scope = options.scope ?? fixtureScope;
  const authorizer =
    options.authorizer ??
    new TestAuthorizer({
      rules: options.rules ?? customerAppointmentRules(actor, undefined, subject),
    });
  const client = createMemoryClient({
    store,
    clock,
    categories: registry,
    authorizer,
    identity: identityFor(actor, subject, {
      scope,
      ...(options.agentId !== undefined
        ? { agentId: options.agentId }
        : actor.id === actors.dispatch.id
          ? { agentId: "dispatch" }
          : {}),
    }),
  });
  return { clock, registry, store, authorizer, client };
}

export interface MemoryFixtureHarnessOptions {
  readonly createStore?: () => MemoryStore;
  readonly initialClock?: string | number;
  readonly clock?: MemoryClock;
}

/**
 * Deterministic store/adapter fixture factory with an explicit reset hook.
 * Reset discards prior state and returns a fresh client at the same initial time.
 */
export class MemoryFixtureHarness {
  private readonly storeFactory: () => MemoryStore;
  private readonly initialClock: string | number | undefined;
  private state: MemoryTestState;

  constructor(options: MemoryFixtureHarnessOptions = {}) {
    this.storeFactory = options.createStore ?? createInMemoryMemoryStore;
    this.initialClock = options.initialClock ?? "2026-12-13T09:00:00.000Z";
    this.state = this.create();
  }

  get current(): MemoryTestState {
    return this.state;
  }

  create(overrides: FixtureStateOptions = {}): MemoryTestState {
    const clock =
      overrides.clock ??
      new FakeClock(
        this.initialClock ?? "2026-12-13T09:00:00.000Z",
      );
    return createMemoryFixtureState({
      ...overrides,
      clock,
      store: overrides.store ?? this.storeFactory(),
    });
  }

  reset(overrides: FixtureStateOptions = {}): MemoryTestState {
    this.state = this.create(overrides);
    return this.state;
  }
}

export function createMemoryFixtureHarness(
  options: MemoryFixtureHarnessOptions = {},
): MemoryFixtureHarness {
  return new MemoryFixtureHarness(options);
}
