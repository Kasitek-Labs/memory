import type { AuthorizedScope, MemoryAuthorizer, MemoryOperation } from "../../src/contracts/index.js";
import type { ActorRef, SubjectRef } from "../../src/contracts/types.js";

export interface TestRule {
  readonly actor: ActorRef;
  readonly categoryId: string;
  readonly version: number;
  readonly operations: readonly MemoryOperation[];
  readonly subject?: SubjectRef;
  readonly subjectType?: string;
  readonly requiredAgentId?: string;
  readonly retentionDays?: number;
  readonly sourceVisible?: boolean;
  readonly recall?: { readonly maxEntries?: number; readonly maxTokens?: number };
}

export interface TestAuthorizerOptions {
  readonly rules?: readonly TestRule[];
  readonly unavailable?: boolean;
}

export class TestAuthorizer implements MemoryAuthorizer {
  readonly rules: TestRule[];
  unavailable: boolean;

  constructor(options: TestAuthorizerOptions = {}) {
    this.rules = [...(options.rules ?? [])];
    this.unavailable = options.unavailable ?? false;
  }

  addRule(rule: TestRule): void {
    this.rules.push(rule);
  }

  removeRules(predicate: (rule: TestRule) => boolean): void {
    for (let index = this.rules.length - 1; index >= 0; index -= 1) {
      if (predicate(this.rules[index]!)) this.rules.splice(index, 1);
    }
  }

  authorize(request: Parameters<MemoryAuthorizer["authorize"]>[0]): AuthorizedScope {
    if (this.unavailable) throw new Error("authorizer unavailable");
    const identity = request.identity;
    const grants = [];
    for (const rule of this.rules) {
      if (!rule.operations.includes(request.operation)) continue;
      if (rule.actor.kind !== identity.actor.kind || rule.actor.id !== identity.actor.id) continue;
      if (
        rule.actor.onBehalfOf !== undefined &&
        rule.actor.onBehalfOf !== identity.actor.onBehalfOf
      ) {
        continue;
      }
      if (rule.requiredAgentId !== undefined && identity.agentId !== rule.requiredAgentId) {
        continue;
      }
      if (
        rule.subject &&
        (rule.subject.type !== identity.subject.type || rule.subject.id !== identity.subject.id)
      ) {
        continue;
      }
      if (rule.subjectType !== undefined && rule.subjectType !== identity.subject.type) continue;
      grants.push({
        categoryId: rule.categoryId,
        version: rule.version,
        ...(rule.retentionDays !== undefined ? { retentionDays: rule.retentionDays } : {}),
        ...(rule.sourceVisible !== undefined ? { sourceVisible: rule.sourceVisible } : {}),
        ...(rule.recall !== undefined ? { recall: rule.recall } : {}),
      });
    }
    return {
      operation: request.operation,
      scope: identity.scope,
      actor: identity.actor,
      subject: identity.subject,
      ...(identity.agentId !== undefined ? { agentId: identity.agentId } : {}),
      categories: grants,
    };
  }
}

export interface TeamMembershipAuthorizerOptions {
  readonly categoryId: string;
  readonly version: number;
  readonly categorySubject: SubjectRef;
  readonly sourceVisible?: boolean;
}

export type TeamAccess = "read" | "write";

export class TeamMembershipAuthorizer implements MemoryAuthorizer {
  private readonly members = new Map<string, Set<TeamAccess>>();
  private readonly options: TeamMembershipAuthorizerOptions;

  constructor(options: TeamMembershipAuthorizerOptions) {
    this.options = options;
  }

  grant(actorId: string, access: TeamAccess): void {
    const current = this.members.get(actorId) ?? new Set<TeamAccess>();
    current.add(access);
    this.members.set(actorId, current);
  }

  revoke(actorId: string, access?: TeamAccess): void {
    if (access === undefined) {
      this.members.delete(actorId);
      return;
    }
    const current = this.members.get(actorId);
    current?.delete(access);
    if (current && current.size === 0) this.members.delete(actorId);
  }

  authorize(request: Parameters<MemoryAuthorizer["authorize"]>[0]): AuthorizedScope {
    const identity = request.identity;
    const base = {
      operation: request.operation,
      scope: identity.scope,
      actor: identity.actor,
      subject: identity.subject,
      ...(identity.agentId !== undefined ? { agentId: identity.agentId } : {}),
    };
    if (
      identity.subject.type !== this.options.categorySubject.type ||
      identity.subject.id !== this.options.categorySubject.id
    ) {
      return { ...base, categories: [] };
    }
    const access = this.members.get(identity.actor.id);
    if (!access || access.size === 0) return { ...base, categories: [] };
    const readOps: MemoryOperation[] = ["recall", "list", "inspect", "inspect-deletion"];
    const writeOps: MemoryOperation[] = ["remember", "correct", "forget"];
    const allowed = new Set<MemoryOperation>([...readOps]);
    if (access.has("write")) for (const op of writeOps) allowed.add(op);
    if (!allowed.has(request.operation)) return { ...base, categories: [] };
    return {
      ...base,
      categories: [
        {
          categoryId: this.options.categoryId,
          version: this.options.version,
          sourceVisible: this.options.sourceVisible ?? false,
        },
      ],
    };
  }
}
