import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-memory-pack-"));

try {
  const packOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const tgzName = fs.readdirSync(tmpDir).find((file) => file.endsWith(".tgz"));
  if (!tgzName) {
    throw new Error(`pnpm pack did not produce a .tgz in ${tmpDir}\n${packOut}`);
  }
  const tgzPath = path.join(tmpDir, tgzName);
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

  const pkg = JSON.parse(fs.readFileSync(path.join(nmDir, "package.json"), "utf8"));
  if (Object.keys(pkg.dependencies ?? {}).length > 0) {
    throw new Error("Packed package must have no runtime dependencies");
  }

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
  const linkPgPeer = () => {
    const target = path.join(consumerDir, "node_modules", "pg");
    const rootPg = path.join(ROOT, "node_modules", "pg");
    if (!fs.existsSync(target) && fs.existsSync(rootPg)) {
      fs.symlinkSync(fs.realpathSync(rootPg), target);
    }
  };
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
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
