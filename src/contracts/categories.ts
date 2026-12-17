export type CategoryFieldType =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "enum"
  | "timeZone";

export interface CategoryFieldSchema {
  readonly type: CategoryFieldType;
  readonly values?: readonly string[];
  readonly searchable?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
}

export interface ObjectValueSchema {
  readonly id: string;
  readonly type: "object";
  readonly fields: Readonly<Record<string, CategoryFieldSchema>>;
}

export interface CategoryKeyDefinition {
  readonly schema: string;
  readonly cardinality: "single";
  readonly retentionDays?: number;
  readonly searchableFields?: readonly string[];
}

export interface RecallBudget {
  readonly maxEntries: number;
  readonly maxTokens: number;
}

export interface MemoryCategoryDefinition {
  readonly id: string;
  readonly version: number;
  readonly subjects: readonly string[];
  readonly mode: "explicit";
  readonly keys: Readonly<Record<string, CategoryKeyDefinition>>;
  readonly retentionDays: number;
  readonly recall: RecallBudget;
}

export interface AuthorizedCategoryGrant {
  readonly categoryId: string;
  readonly version: number;
  readonly retentionDays?: number;
  readonly sourceVisible?: boolean;
  readonly recall?: Partial<RecallBudget>;
}
