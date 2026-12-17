import { MemoryValidationError } from "../contracts/errors.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function canonicalJson(value: unknown, label = "value"): string {
  const visit = (item: unknown, path: string): string => {
    if (item === null) return "null";
    if (typeof item === "string") return JSON.stringify(item);
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "number") {
      if (!Number.isFinite(item)) {
        throw new MemoryValidationError("Value is not canonical JSON", [`${path}: non-finite number`]);
      }
      return JSON.stringify(item);
    }
    if (Array.isArray(item)) {
      return `[${item.map((child, index) => visit(child, `${path}[${index}]`)).join(",")}]`;
    }
    if (isPlainObject(item)) {
      const keys = Object.keys(item).sort();
      return `{${keys
        .map((key) => `${JSON.stringify(key)}:${visit(item[key], `${path}.${key}`)}`)
        .join(",")}}`;
    }
    throw new MemoryValidationError("Value is not canonical JSON", [
      `${path}: unsupported ${typeof item}`,
    ]);
  };
  return visit(value, label);
}

export function jsonClone<T>(value: T): T {
  return structuredClone(value);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}
