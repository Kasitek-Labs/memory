export type MemoryErrorCode =
  | "validation_error"
  | "authorization_error"
  | "not_found"
  | "conflict"
  | "store_unavailable"
  | "retrieval_error";

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;

  constructor(code: MemoryErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class MemoryValidationError extends MemoryError {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super("validation_error", issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
    this.issues = [...issues];
  }
}

export type AuthorizationFailureReason =
  | "denied"
  | "unavailable"
  | "invalid_scope";

export class MemoryAuthorizationError extends MemoryError {
  readonly reason: AuthorizationFailureReason;

  constructor(reason: AuthorizationFailureReason, message?: string) {
    super(
      "authorization_error",
      message ??
        (reason === "unavailable"
          ? "Memory authorization is unavailable"
          : reason === "invalid_scope"
            ? "Memory authorization returned an invalid scope"
            : "Memory operation is not authorized"),
    );
    this.reason = reason;
  }
}

export class MemoryNotFoundError extends MemoryError {
  constructor(message = "Memory record not found") {
    super("not_found", message);
  }
}

export type ConflictReason =
  | "stale_version"
  | "operation_reused"
  | "operation_expired"
  | "operation_closed"
  | "active_record_exists"
  | "backdated_source";

export class MemoryConflictError extends MemoryError {
  readonly reason: ConflictReason;

  constructor(reason: ConflictReason, message?: string) {
    super(
      "conflict",
      message ??
        (reason === "stale_version"
          ? "Memory version does not match the active revision"
          : reason === "operation_reused"
            ? "Operation key was already used with different input"
            : reason === "operation_expired"
              ? "Operation key is outside the deduplication window"
              : reason === "operation_closed"
                ? "Operation key belongs to a closed memory generation"
                : reason === "active_record_exists"
                  ? "An active memory already exists for this key"
                  : "Source is older than the active correction"),
    );
    this.reason = reason;
  }
}

export class MemoryStoreUnavailableError extends MemoryError {
  readonly retryable: boolean;

  constructor(message = "Memory store is unavailable", retryable = true) {
    super("store_unavailable", message);
    this.retryable = retryable;
  }
}

export type RetrievalFailureReason =
  | "unsupported_mode"
  | "egress_denied"
  | "identity_mismatch"
  | "provider_unavailable"
  | "timeout"
  | "aborted"
  | "malformed_vector"
  | "index_unavailable"
  | "vector_extension_unavailable";

export class MemoryRetrievalError extends MemoryError {
  readonly reason: RetrievalFailureReason;
  readonly retryable: boolean;

  constructor(
    reason: RetrievalFailureReason,
    message?: string,
    retryable = reason === "provider_unavailable" || reason === "timeout" || reason === "index_unavailable",
  ) {
    super("retrieval_error", message ?? `Memory retrieval failed: ${reason}`);
    this.reason = reason;
    this.retryable = retryable;
  }
}
