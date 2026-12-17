import type {
  CategoryFieldSchema,
  CategoryKeyDefinition,
  MemoryCategoryDefinition,
  ObjectValueSchema,
  RecallBudget,
} from "../contracts/categories.js";
import { MemoryValidationError } from "../contracts/errors.js";
import { isPlainRecord } from "../validation/canonical.js";

const FIELD_TYPES = ["string", "integer", "number", "boolean", "enum", "timeZone"] as const;
const SEARCHABLE_TYPES = new Set(["string", "enum", "timeZone"]);
const TIME_ZONE_PATTERN = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)$/;

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function checkAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  issues: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) issues.push(`${label}.${key}: unknown field`);
  }
}

function isValidFieldSchema(field: unknown, label: string, issues: string[]): CategoryFieldSchema {
  if (!isPlainRecord(field)) {
    issues.push(`${label}: must be an object`);
    return { type: "string" };
  }
  checkAllowedKeys(
    field,
    ["type", "values", "searchable", "minLength", "maxLength", "min", "max"],
    label,
    issues,
  );
  const type = field.type;
  if (typeof type !== "string" || !(FIELD_TYPES as readonly string[]).includes(type)) {
    issues.push(`${label}.type: unsupported field type`);
  }
  if (field.searchable !== undefined && typeof field.searchable !== "boolean") {
    issues.push(`${label}.searchable: must be a boolean`);
  }
  if (type === "enum") {
    if (
      !Array.isArray(field.values) ||
      field.values.length === 0 ||
      field.values.some((item) => !nonBlank(item)) ||
      new Set(field.values).size !== field.values.length
    ) {
      issues.push(`${label}.values: enum requires unique non-blank string values`);
    }
  } else if (field.values !== undefined) {
    issues.push(`${label}.values: only allowed for enum fields`);
  }
  for (const bound of ["minLength", "maxLength"] as const) {
    if (
      field[bound] !== undefined &&
      (typeof field[bound] !== "number" || !Number.isSafeInteger(field[bound]) || field[bound] < 0)
    ) {
      issues.push(`${label}.${bound}: must be a non-negative integer`);
    }
  }
  if (
    typeof field.minLength === "number" &&
    typeof field.maxLength === "number" &&
    field.minLength > field.maxLength
  ) {
    issues.push(`${label}: minLength cannot exceed maxLength`);
  }
  for (const bound of ["min", "max"] as const) {
    if (
      field[bound] !== undefined &&
      (typeof field[bound] !== "number" || !Number.isFinite(field[bound]))
    ) {
      issues.push(`${label}.${bound}: must be a finite number`);
    }
  }
  if (typeof field.min === "number" && typeof field.max === "number" && field.min > field.max) {
    issues.push(`${label}: min cannot exceed max`);
  }
  return field as unknown as CategoryFieldSchema;
}

function validateObjectSchema(value: unknown): ObjectValueSchema {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid value schema", ["schema: must be an object"]);
  }
  checkAllowedKeys(value, ["id", "type", "fields"], "schema", issues);
  if (!nonBlank(value.id)) issues.push("schema.id: must be a non-blank string");
  if (value.type !== "object") issues.push('schema.type: must be "object"');
  if (!isPlainRecord(value.fields) || Object.keys(value.fields).length === 0) {
    issues.push("schema.fields: must be a non-empty object");
  } else {
    for (const [name, field] of Object.entries(value.fields)) {
      if (!nonBlank(name)) issues.push("schema.fields: field names must be non-blank");
      isValidFieldSchema(field, `schema.fields.${name}`, issues);
    }
  }
  if (issues.length > 0) throw new MemoryValidationError("Invalid value schema", issues);
  return deepFreeze({
    id: value.id as string,
    type: "object",
    fields: value.fields as Record<string, CategoryFieldSchema>,
  });
}

function validateRetentionDays(value: unknown, label: string, issues: string[]): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    issues.push(`${label}: must be a positive finite number of days`);
    return 1;
  }
  return value;
}

function validateRecallBudget(value: unknown, label: string, issues: string[]): RecallBudget {
  if (!isPlainRecord(value)) {
    issues.push(`${label}: must be an object`);
    return { maxEntries: 1, maxTokens: 0 };
  }
  checkAllowedKeys(value, ["maxEntries", "maxTokens"], label, issues);
  const maxEntries = value.maxEntries;
  if (
    typeof maxEntries !== "number" ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1
  ) {
    issues.push(`${label}.maxEntries: must be a positive integer`);
  }
  const maxTokens = value.maxTokens;
  if (
    typeof maxTokens !== "number" ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 0
  ) {
    issues.push(`${label}.maxTokens: must be a non-negative integer`);
  }
  return {
    maxEntries: typeof maxEntries === "number" && maxEntries >= 1 ? maxEntries : 1,
    maxTokens: typeof maxTokens === "number" && maxTokens >= 0 ? maxTokens : 0,
  };
}

function validateKeyDefinition(
  value: unknown,
  label: string,
  schemas: ReadonlyMap<string, ObjectValueSchema>,
  issues: string[],
): CategoryKeyDefinition {
  if (!isPlainRecord(value)) {
    issues.push(`${label}: must be an object`);
    return { schema: "", cardinality: "single" };
  }
  checkAllowedKeys(
    value,
    ["schema", "cardinality", "retentionDays", "searchableFields"],
    label,
    issues,
  );
  let schema: ObjectValueSchema | undefined;
  if (!nonBlank(value.schema)) {
    issues.push(`${label}.schema: must be a non-blank schema id`);
  } else {
    schema = schemas.get(value.schema);
    if (!schema) issues.push(`${label}.schema: unknown schema "${value.schema}"`);
  }
  if (value.cardinality !== "single") {
    issues.push(`${label}.cardinality: only "single" is supported`);
  }
  if (value.retentionDays !== undefined) {
    validateRetentionDays(value.retentionDays, `${label}.retentionDays`, issues);
  }
  if (value.searchableFields !== undefined) {
    if (
      !Array.isArray(value.searchableFields) ||
      value.searchableFields.some((field) => !nonBlank(field)) ||
      new Set(value.searchableFields).size !== value.searchableFields.length
    ) {
      issues.push(`${label}.searchableFields: must be unique non-blank field names`);
    } else if (schema) {
      for (const fieldName of value.searchableFields) {
        const field = schema.fields[fieldName];
        if (!field) {
          issues.push(`${label}.searchableFields: unknown field "${fieldName}"`);
        } else if (!SEARCHABLE_TYPES.has(field.type)) {
          issues.push(`${label}.searchableFields: field "${fieldName}" is not searchable text`);
        } else if (field.searchable === false) {
          issues.push(`${label}.searchableFields: field "${fieldName}" is marked non-searchable`);
        }
      }
    }
  }
  const key: CategoryKeyDefinition = {
    schema: value.schema as string,
    cardinality: "single",
  };
  return {
    ...key,
    ...(value.retentionDays !== undefined ? { retentionDays: value.retentionDays as number } : {}),
    ...(value.searchableFields !== undefined
      ? { searchableFields: [...(value.searchableFields as string[])] }
      : {}),
  };
}

function validateCategory(
  value: unknown,
  schemas: ReadonlyMap<string, ObjectValueSchema>,
): MemoryCategoryDefinition {
  const issues: string[] = [];
  if (!isPlainRecord(value)) {
    throw new MemoryValidationError("Invalid memory category", ["category: must be an object"]);
  }
  checkAllowedKeys(
    value,
    ["id", "version", "subjects", "mode", "keys", "retentionDays", "recall"],
    "category",
    issues,
  );
  if (!nonBlank(value.id)) issues.push("category.id: must be a non-blank string");
  if (
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1
  ) {
    issues.push("category.version: must be a positive integer");
  }
  if (
    !Array.isArray(value.subjects) ||
    value.subjects.length === 0 ||
    value.subjects.some((subject) => !nonBlank(subject)) ||
    new Set(value.subjects).size !== value.subjects.length
  ) {
    issues.push("category.subjects: must contain unique non-blank subject types");
  }
  if (value.mode !== "explicit") {
    issues.push('category.mode: only "explicit" is supported');
  }
  const keys: Record<string, CategoryKeyDefinition> = {};
  if (!isPlainRecord(value.keys) || Object.keys(value.keys).length === 0) {
    issues.push("category.keys: must be a non-empty object");
  } else {
    for (const [keyName, keyDef] of Object.entries(value.keys)) {
      if (!nonBlank(keyName)) issues.push("category.keys: key names must be non-blank");
      keys[keyName] = validateKeyDefinition(
        keyDef,
        `category.keys.${keyName}`,
        schemas,
        issues,
      );
    }
  }
  const retentionDays = validateRetentionDays(
    value.retentionDays,
    "category.retentionDays",
    issues,
  );
  const recall = validateRecallBudget(value.recall, "category.recall", issues);
  if (issues.length > 0) throw new MemoryValidationError("Invalid memory category", issues);
  return deepFreeze({
    id: value.id as string,
    version: value.version as number,
    subjects: value.subjects as string[],
    mode: "explicit",
    keys,
    retentionDays,
    recall,
  });
}

function validTimeZone(value: string): boolean {
  if (!TIME_ZONE_PATTERN.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export class MemoryCategoryRegistry {
  private readonly schemas = new Map<string, ObjectValueSchema>();
  private readonly categories = new Map<string, Map<number, MemoryCategoryDefinition>>();

  registerSchema(schema: unknown): ObjectValueSchema {
    const validated = validateObjectSchema(schema);
    if (this.schemas.has(validated.id)) {
      throw new MemoryValidationError("Invalid value schema", [
        `schema.id: "${validated.id}" is already registered`,
      ]);
    }
    this.schemas.set(validated.id, validated);
    return validated;
  }

  registerCategory(category: unknown): MemoryCategoryDefinition {
    const validated = validateCategory(category, this.schemas);
    const versions = this.categories.get(validated.id) ?? new Map<number, MemoryCategoryDefinition>();
    if (versions.has(validated.version)) {
      throw new MemoryValidationError("Invalid memory category", [
        `category.version: "${validated.id}" version ${validated.version} is already registered`,
      ]);
    }
    versions.set(validated.version, validated);
    this.categories.set(validated.id, versions);
    return validated;
  }

  getSchema(id: string): ObjectValueSchema | undefined {
    return this.schemas.get(id);
  }

  resolve(categoryId: string, version?: number): MemoryCategoryDefinition | undefined {
    if (!nonBlank(categoryId)) {
      throw new MemoryValidationError("Invalid category reference", [
        "categoryId: must be a non-blank string",
      ]);
    }
    const versions = this.categories.get(categoryId);
    if (!versions) return undefined;
    if (version === undefined) {
      let latest: MemoryCategoryDefinition | undefined;
      for (const candidate of versions.values()) {
        if (!latest || candidate.version > latest.version) latest = candidate;
      }
      return latest;
    }
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new MemoryValidationError("Invalid category reference", [
        "version: must be a positive integer",
      ]);
    }
    return versions.get(version);
  }

  resolveLatest(categoryId: string): MemoryCategoryDefinition | undefined {
    return this.resolve(categoryId);
  }

  assertSubjectAllowed(category: MemoryCategoryDefinition, subjectType: string): void {
    if (!category.subjects.includes(subjectType)) {
      throw new MemoryValidationError("Invalid memory subject", [
        `subject.type: "${subjectType}" is not allowed for category "${category.id}"`,
      ]);
    }
  }

  validateValue(
    category: MemoryCategoryDefinition,
    key: string,
    value: unknown,
  ): void {
    const keyDef = category.keys[key];
    if (!keyDef) {
      throw new MemoryValidationError("Invalid memory key", [
        `target.key: "${key}" is not defined for category "${category.id}"`,
      ]);
    }
    const schema = this.schemas.get(keyDef.schema);
    if (!schema) {
      throw new MemoryValidationError("Invalid memory schema", [
        `schema: "${keyDef.schema}" is not registered`,
      ]);
    }
    const issues: string[] = [];
    if (!isPlainRecord(value)) {
      throw new MemoryValidationError("Invalid memory value", ["value: must be an object"]);
    }
    for (const provided of Object.keys(value)) {
      if (!(provided in schema.fields)) {
        issues.push(`value.${provided}: unknown field`);
      }
    }
    for (const [fieldName, fieldSchema] of Object.entries(schema.fields)) {
      const fieldValue = value[fieldName];
      if (fieldValue === undefined) {
        issues.push(`value.${fieldName}: required`);
        continue;
      }
      switch (fieldSchema.type) {
        case "string": {
          if (typeof fieldValue !== "string") {
            issues.push(`value.${fieldName}: must be a string`);
            break;
          }
          if (fieldSchema.minLength !== undefined && fieldValue.length < fieldSchema.minLength) {
            issues.push(`value.${fieldName}: shorter than ${fieldSchema.minLength}`);
          }
          if (fieldSchema.maxLength !== undefined && fieldValue.length > fieldSchema.maxLength) {
            issues.push(`value.${fieldName}: longer than ${fieldSchema.maxLength}`);
          }
          break;
        }
        case "integer": {
          if (typeof fieldValue !== "number" || !Number.isSafeInteger(fieldValue)) {
            issues.push(`value.${fieldName}: must be an integer`);
            break;
          }
          if (fieldSchema.min !== undefined && fieldValue < fieldSchema.min) {
            issues.push(`value.${fieldName}: below ${fieldSchema.min}`);
          }
          if (fieldSchema.max !== undefined && fieldValue > fieldSchema.max) {
            issues.push(`value.${fieldName}: above ${fieldSchema.max}`);
          }
          break;
        }
        case "number": {
          if (typeof fieldValue !== "number" || !Number.isFinite(fieldValue)) {
            issues.push(`value.${fieldName}: must be a finite number`);
            break;
          }
          if (fieldSchema.min !== undefined && fieldValue < fieldSchema.min) {
            issues.push(`value.${fieldName}: below ${fieldSchema.min}`);
          }
          if (fieldSchema.max !== undefined && fieldValue > fieldSchema.max) {
            issues.push(`value.${fieldName}: above ${fieldSchema.max}`);
          }
          break;
        }
        case "boolean": {
          if (typeof fieldValue !== "boolean") {
            issues.push(`value.${fieldName}: must be a boolean`);
          }
          break;
        }
        case "enum": {
          if (typeof fieldValue !== "string" || !fieldSchema.values?.includes(fieldValue)) {
            issues.push(
              `value.${fieldName}: must be one of ${fieldSchema.values?.join(", ") ?? "(none)"}`,
            );
          }
          break;
        }
        case "timeZone": {
          if (typeof fieldValue !== "string" || !validTimeZone(fieldValue)) {
            issues.push(`value.${fieldName}: must be a valid IANA time zone`);
          }
          break;
        }
        default:
          issues.push(`value.${fieldName}: unsupported field schema`);
      }
    }
    if (issues.length > 0) throw new MemoryValidationError("Invalid memory value", issues);
  }

  searchableFields(category: MemoryCategoryDefinition, key: string): readonly string[] {
    const keyDef = category.keys[key];
    if (!keyDef) return [];
    if (keyDef.searchableFields) return [...keyDef.searchableFields];
    const schema = this.schemas.get(keyDef.schema);
    if (!schema) return [];
    return Object.entries(schema.fields)
      .filter(
        ([, field]) => SEARCHABLE_TYPES.has(field.type) && field.searchable !== false,
      )
      .map(([name]) => name);
  }
}

export function createCategoryRegistry(): MemoryCategoryRegistry {
  return new MemoryCategoryRegistry();
}
