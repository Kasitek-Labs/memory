import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("package boundaries", () => {
  it("keeps zero runtime dependencies and a valid ESM package contract", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.type).toBe("module");
    expect(pkg.license).toBe("MIT");
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.exports["."].default).toBe("./dist/index.js");
  });

  it("passes the source boundary check", () => {
    const out = execFileSync(process.execPath, ["scripts/check-boundaries.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("check-boundaries: OK");
  });
});
