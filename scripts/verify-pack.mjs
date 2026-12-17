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

  const checkScript = `
    import { MEMORY_PACKAGE_NAME } from "@kasitek/memory";
    if (MEMORY_PACKAGE_NAME !== "@kasitek/memory") {
      throw new Error("Unexpected package export: " + MEMORY_PACKAGE_NAME);
    }
    console.log("verify-pack: OK (${tgzName})");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", checkScript], {
    cwd: consumerDir,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
