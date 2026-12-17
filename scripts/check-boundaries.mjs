import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");

const FORBIDDEN_EXTERNAL_IMPORTS = [
  /^postgres$/,
  /^@prisma\//,
  /^prisma$/,
  /^mysql/,
  /^redis$/,
  /^ioredis$/,
  /^better-sqlite3$/,
  /^mongodb$/,
  /^@aws-sdk\//,
  /^openai$/,
  /^@anthropic-ai\//,
];

function collectTsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function extractSpecifiers(source) {
  const specs = [];
  const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let match;
    while ((match = re.exec(source)) !== null) specs.push(match[1]);
  }
  return specs;
}

function main() {
  const errors = [];
  const files = collectTsFiles(SRC_DIR);
  if (files.length === 0) {
    console.error("check-boundaries: no TypeScript files found under src/");
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push(
      `package.json must have zero runtime dependencies (found: ${Object.keys(pkg.dependencies).join(", ")})`,
    );
  }
  if (pkg.type !== "module") errors.push('package.json must set "type": "module"');
  if (pkg.license !== "MIT") errors.push('package.json must declare the MIT license');
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const jsPath = typeof target === "string" ? target : target?.default;
    if (!jsPath || !jsPath.startsWith("./dist/") || !jsPath.endsWith(".js")) {
      errors.push(`Invalid export target for "${subpath}": ${JSON.stringify(target)}`);
      continue;
    }
    const srcCandidate = path.join(
      ROOT,
      "src",
      `${jsPath.slice("./dist/".length, -".js".length)}.ts`,
    );
    if (!fs.existsSync(srcCandidate)) {
      errors.push(`Export "${subpath}" has no matching source file ${path.relative(ROOT, srcCandidate)}`);
    }
  }
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    const inPostgres = rel.startsWith("src/postgres/");
    const inPgVector = rel.startsWith("src/pgvector/");
    const inSqlite = rel.startsWith("src/sqlite/");
    for (const spec of extractSpecifiers(source)) {
      if (spec === "pg") {
        if (!inPostgres && !inPgVector) {
          errors.push(`${rel} imports pg outside src/postgres/ or src/pgvector/`);
        }
        continue;
      }
      if (spec === "node:sqlite") {
        if (!inSqlite) {
          errors.push(`${rel} imports node:sqlite outside src/sqlite/`);
        }
        continue;
      }
      if (!spec.startsWith(".") && !spec.startsWith("node:")) {
        errors.push(`${rel} imports external module "${spec}"`);
      }
      if (FORBIDDEN_EXTERNAL_IMPORTS.some((pattern) => pattern.test(spec))) {
        errors.push(`${rel} imports forbidden driver "${spec}"`);
      }
      if (spec.startsWith(".") && spec.includes("/test/")) {
        errors.push(`${rel} imports test code "${spec}"`);
      }
      if (
        !inPostgres &&
        !inPgVector &&
        (spec.includes("/postgres/") || spec.includes("../postgres"))
      ) {
        errors.push(`${rel} imports PostgreSQL adapter code`);
      }
      if (
        !inPgVector &&
        spec.startsWith(".") &&
        (spec.includes("/pgvector/") || spec.includes("../pgvector"))
      ) {
        errors.push(`${rel} imports optional pgvector adapter code`);
      }
      if (!inSqlite && (spec.includes("/sqlite/") || spec.includes("../sqlite"))) {
        errors.push(`${rel} imports SQLite adapter code`);
      }
      if (
        !rel.startsWith("src/embeddings/") &&
        spec.startsWith(".") &&
        (spec.includes("/embeddings/") || spec.includes("../embeddings"))
      ) {
        errors.push(`${rel} imports optional embedding provider code`);
      }
    }
  }
  if (errors.length > 0) {
    console.error(`check-boundaries: FAILED\n- ${errors.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`check-boundaries: OK (${files.length} files)`);
}

main();
