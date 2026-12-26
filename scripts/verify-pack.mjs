import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tarball") args.tarball = argv[++index];
    else if (arg.startsWith("--tarball=")) args.tarball = arg.slice("--tarball=".length);
    else throw new Error(`verify-pack: unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-memory-pack-"));

try {
  let tgzPath;
  if (args.tarball) {
    tgzPath = path.resolve(args.tarball);
    if (!fs.existsSync(tgzPath)) {
      throw new Error(`verify-pack: tarball not found: ${tgzPath}`);
    }
  } else {
    const packOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const tgzName = fs.readdirSync(tmpDir).find((file) => file.endsWith(".tgz"));
    if (!tgzName) {
      throw new Error(`pnpm pack did not produce a .tgz in ${tmpDir}\n${packOut}`);
    }
    tgzPath = path.join(tmpDir, tgzName);
  }
  const tgzName = path.basename(tgzPath);
  const consumerDir = path.join(tmpDir, "consumer");
  fs.mkdirSync(consumerDir);
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "pack-consumer", private: true, type: "module" }, null, 2),
  );
  execFileSync("tar", ["-xzf", tgzPath, "-C", consumerDir], { stdio: "inherit" });
  const nmDir = path.join(consumerDir, "node_modules", "@kasitek", "memory");
  fs.mkdirSync(path.dirname(nmDir), { recursive: true });
  fs.renameSync(path.join(consumerDir, "package"), nmDir);

  const sourcePkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(nmDir, "package.json"), "utf8"));
  if (pkg.name !== sourcePkg.name || pkg.version !== sourcePkg.version) {
    throw new Error(
      `Packed artifact identity mismatch: expected ${sourcePkg.name}@${sourcePkg.version}, got ${pkg.name}@${pkg.version}`,
    );
  }
  if (Object.keys(pkg.dependencies ?? {}).length > 0) {
    throw new Error("Packed package must have no runtime dependencies");
  }

  const linkPgPeer = () => {
    const target = path.join(consumerDir, "node_modules", "pg");
    const rootPg = path.join(ROOT, "node_modules", "pg");
    if (!fs.existsSync(target) && fs.existsSync(rootPg)) {
      fs.symlinkSync(fs.realpathSync(rootPg), target);
    }
  };
  linkPgPeer();

  // Import every declared public export from the packed archive without a workspace link.
  const exportCheck = `
    import * as root from "@kasitek/memory";
    import * as sqlite from "@kasitek/memory/sqlite";
    import * as postgres from "@kasitek/memory/postgres";
    import * as embeddings from "@kasitek/memory/embeddings";
    import * as pgvector from "@kasitek/memory/pgvector";
    if (root.MEMORY_PACKAGE_NAME !== "@kasitek/memory") throw new Error("Memory root export mismatch");
    if (typeof root.createMemoryClient !== "function") throw new Error("Missing createMemoryClient");
    if (typeof sqlite.createSqliteMemoryStore !== "function") throw new Error("Missing sqlite adapter");
    if (typeof postgres.createPostgresMemoryStore !== "function") throw new Error("Missing postgres adapter");
    if (typeof embeddings.createDeterministicEmbeddingProvider !== "function") throw new Error("Missing embeddings export");
    if (typeof pgvector.createPgVectorMemoryStore !== "function") throw new Error("Missing pgvector adapter");
    console.log("verify-pack: packed public exports OK");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", exportCheck], {
    cwd: consumerDir,
    stdio: "inherit",
  });

  // Run the committed consumer example using only the packed archive's public exports.
  fs.copyFileSync(
    path.join(ROOT, "examples", "scheduling.mjs"),
    path.join(consumerDir, "scheduling.mjs"),
  );
  execFileSync(process.execPath, ["scheduling.mjs"], {
    cwd: consumerDir,
    stdio: "inherit",
  });
  fs.copyFileSync(
    path.join(ROOT, "examples", "persistence.mjs"),
    path.join(consumerDir, "persistence.mjs"),
  );
  execFileSync(process.execPath, ["persistence.mjs", "--adapter", "memory"], {
    cwd: consumerDir,
    stdio: "inherit",
  });
  execFileSync(process.execPath, ["persistence.mjs", "--adapter", "sqlite"], {
    cwd: consumerDir,
    stdio: "inherit",
  });
  if (process.env.MEMORY_TEST_POSTGRES_URL) {
    linkPgPeer();
    execFileSync(
      process.execPath,
      [
        "persistence.mjs",
        "--adapter",
        "postgres",
        "--url",
        process.env.MEMORY_TEST_POSTGRES_URL,
      ],
      { cwd: consumerDir, stdio: "inherit" },
    );
  } else {
    console.log(
      "verify-pack: skipped packed PostgreSQL example (MEMORY_TEST_POSTGRES_URL not set)",
    );
  }
  fs.copyFileSync(
    path.join(ROOT, "examples", "retrieval.mjs"),
    path.join(consumerDir, "retrieval.mjs"),
  );
  if (process.env.MEMORY_TEST_PGVECTOR_URL) {
    linkPgPeer();
    execFileSync(
      process.execPath,
      ["retrieval.mjs", "--url", process.env.MEMORY_TEST_PGVECTOR_URL],
      { cwd: consumerDir, stdio: "inherit" },
    );
  } else {
    console.log(
      "verify-pack: skipped packed pgvector retrieval example (MEMORY_TEST_PGVECTOR_URL not set)",
    );
  }
  console.log(`verify-pack: OK (${tgzName})`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
