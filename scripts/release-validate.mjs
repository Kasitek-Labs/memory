import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function fail(message) {
  console.error(`release-validate: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, tag: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tag") args.tag = argv[++index];
    else if (arg === "--notes-out") args.notesOut = path.resolve(argv[++index]);
    else if (arg === "--root") args.root = path.resolve(argv[++index]);
    else if (arg.startsWith("--tag=")) args.tag = arg.slice("--tag=".length);
    else if (arg.startsWith("--root=")) args.root = path.resolve(arg.slice("--root=".length));
    else fail(`unknown argument: ${arg}`);
  }
  return args;
}

function readJson(root, relativePath) {
  const file = path.join(root, relativePath);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    fail(`missing required file ${relativePath}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`${relativePath} is not valid JSON: ${error.message}`);
  }
}

function requireSemver(value, label) {
  if (typeof value !== "string" || !SEMVER.test(value)) {
    fail(`${label} must be a stable SemVer version (X.Y.Z); found ${JSON.stringify(value)}`);
  }
  if (value === "0.0.0") {
    fail(`${label} still uses the 0.0.0 placeholder; bump the release version before tagging`);
  }
  return value;
}

function validateChangelogDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function setOutput(key, value) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) return;
  fs.appendFileSync(output, `${key}=${value}\n`);
}

const args = parseArgs(process.argv.slice(2));
if (!args.tag) fail("usage: node scripts/release-validate.mjs --tag vX.Y.Z [--root <dir>]");

const root = args.root;
const tag = args.tag;
if (!tag.startsWith("v") || !SEMVER.test(tag.slice(1))) {
  fail(`release tag ${JSON.stringify(tag)} must be v<stable SemVer> (for example v0.2.0)`);
}
if (tag.slice(1) === "0.0.0") {
  fail("release tag v0.0.0 is a placeholder and cannot be released");
}

const packageJson = readJson(root, "package.json");
if (packageJson.name !== "@kasitek/memory") {
  fail(`package.json name must be @kasitek/memory; found ${JSON.stringify(packageJson.name)}`);
}
const version = requireSemver(packageJson.version, "package.json version");
if (tag !== `v${version}`) {
  fail(`release tag ${tag} does not match package.json version ${version}`);
}

const changelogPath = path.join(root, "CHANGELOG.md");
let changelog;
try {
  changelog = fs.readFileSync(changelogPath, "utf8");
} catch {
  fail("missing required file CHANGELOG.md");
}
const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const headingPattern = new RegExp(
  `^## \\[${escapedVersion}\\] - (\\d{4}-\\d{2}-\\d{2})\\s*$`,
  "m",
);
const heading = headingPattern.exec(changelog);
if (!heading) {
  fail(
    `CHANGELOG.md requires a dated heading "## [${version}] - YYYY-MM-DD" before releasing ${tag}`,
  );
}
const releaseDate = heading[1];
if (!validateChangelogDate(releaseDate)) {
  fail(`CHANGELOG.md release date ${releaseDate} for ${version} is not a valid calendar date`);
}


const afterHeading = changelog.slice(heading.index + heading[0].length);
const releaseBody = afterHeading.split(/^## /m)[0]
  .replace(/^\[[^\]]+\]:\s+https?:.*$/gm, "").trim();
if (!releaseBody || !releaseBody.split("\n").some(line => line.trim() && !line.startsWith("#"))) {
  fail("CHANGELOG.md release entry must contain release notes");
}
if ([...changelog.matchAll(new RegExp(headingPattern.source, "gm"))].length !== 1) {
  fail("CHANGELOG.md must contain exactly one heading for the release version");
}
if (args.notesOut) fs.writeFileSync(args.notesOut, `${heading[0].trim()}\n\n${releaseBody}\n`);

console.log(
  `release-validate: OK (tag ${tag}, @kasitek/memory ${version}, changelog ${releaseDate})`,
);
setOutput("tag", tag);
setOutput("version", version);
setOutput("release_date", releaseDate);
