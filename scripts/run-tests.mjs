#!/usr/bin/env node
// Discovers every Node test file in the workspace and runs them in one pass.
// Usage: node scripts/run-tests.mjs [--list]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");

const SCOPE_PATTERNS = [
  { dir: "packages", pattern: /^packages\/[^/]+\/test\/.*\.test\.ts$/ },
  { dir: "server/test", pattern: /^server\/test\/.*\.test\.ts$/ },
  { dir: "web/test", pattern: /^web\/test\/.*\.test\.ts$/ },
  { dir: "scripts", pattern: /^scripts\/.*\.test\.mjs$/ },
];

const SKIP_DIRS = new Set(["node_modules", "target-quick-compose-check"]);

function shouldSkipDir(name) {
  return SKIP_DIRS.has(name) || name.startsWith("target-") || name === ".git";
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (shouldSkipDir(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function discoverTests() {
  const files = [];
  for (const scope of SCOPE_PATTERNS) {
    for (const absolute of walk(path.join(ROOT, scope.dir))) {
      const relative = path.relative(ROOT, absolute).split(path.sep).join("/");
      if (scope.pattern.test(relative)) files.push(relative);
    }
  }
  return files.sort();
}

function scopeOf(file) {
  if (file.startsWith("packages/")) return `packages/${file.split("/")[1] ?? "unknown"}`;
  return file.startsWith("server/test/") ? "server/test" : file.startsWith("web/test/") ? "web/test" : "scripts";
}

const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg !== "--list");
if (unknown.length > 0) {
  console.error(`[run-tests] unknown argument(s): ${unknown.join(" ")}`);
  console.error("usage: node scripts/run-tests.mjs [--list]");
  process.exit(2);
}

const tests = discoverTests();
if (tests.length === 0) {
  console.error("[run-tests] no test files discovered; refusing to run an empty suite");
  process.exit(1);
}

const counts = new Map();
for (const test of tests) counts.set(scopeOf(test), (counts.get(scopeOf(test)) ?? 0) + 1);

console.log(`[run-tests] discovered ${tests.length} test files`);
console.log(`[run-tests] by scope: ${Array.from(counts, ([scope, count]) => `${scope}=${count}`).join(" ")}`);
console.log("[run-tests] files:");
for (const test of tests) console.log(`  ${test}`);

if (args.includes("--list")) {
  console.log("[run-tests] --list requested; skipping build and test execution");
  process.exit(0);
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
console.log("[run-tests] building server: npm run build:server");
// Node on Windows refuses to spawn .cmd files without a shell (EINVAL).
const build = spawnSync(npm, ["run", "build:server"], {
  cwd: ROOT,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (build.error) {
  console.error(`[run-tests] failed to start build: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) {
  console.error(`[run-tests] build:server failed with exit code ${build.status ?? "unknown"}`);
  process.exit(build.status ?? 1);
}

console.log(`[run-tests] running ${tests.length} test files with node --test`);
// Several suites spawn servers on fixed ports or own child processes. Running
// them fully parallel makes them fight over ports and occasionally hang.
const result = spawnSync(
  process.execPath,
  ["--test-concurrency=1", "--import", "tsx", "--test", ...tests],
  {
  cwd: ROOT,
  stdio: "inherit",
  },
);
if (result.error) {
  console.error(`[run-tests] failed to start test runner: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
