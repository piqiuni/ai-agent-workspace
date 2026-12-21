#!/usr/bin/env node
// Enforces the repository source file line-count limit across server, web, and Tauri sources.
// Usage: node scripts/check-source-lines.mjs [--max-lines=<n>] [--roots=<dir1,dir2>] [--json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
export const DEFAULT_ROOTS = ["server/src", "web/src", "src-tauri/src"];
export const DEFAULT_EXTENSIONS = [".ts", ".tsx", ".rs", ".css", ".js", ".mjs", ".cs"];
export const DEFAULT_MAX_LINES = 800;
export const IGNORED_DIRS = new Set(["node_modules", "dist", "target", ".git"]);

const USAGE =
  "usage: node scripts/check-source-lines.mjs [--max-lines=<n>] [--roots=<dir1,dir2>] [--json]";

export function countLines(content) {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return body.split("\n").length;
}

function parsePositiveInt(raw, flagName) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flagName} must be a positive integer, received "${raw}"`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flagName} must be a positive integer, received "${raw}"`);
  }
  return value;
}

function parseRootsValue(raw) {
  const roots = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (roots.length === 0) {
    throw new Error("--roots requires at least one non-empty directory");
  }
  return roots;
}

export function parseArgs(argv = process.argv.slice(2)) {
  let maxLines = DEFAULT_MAX_LINES;
  let roots = [...DEFAULT_ROOTS];
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--max-lines") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--max-lines requires a value");
      }
      maxLines = parsePositiveInt(next, "--max-lines");
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-lines=")) {
      maxLines = parsePositiveInt(arg.slice("--max-lines=".length), "--max-lines");
      continue;
    }
    if (arg === "--roots") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--roots requires a value");
      }
      roots = parseRootsValue(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--roots=")) {
      roots = parseRootsValue(arg.slice("--roots=".length));
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  return { maxLines, roots, json };
}

function compareByLinesDesc(a, b) {
  if (b.lines !== a.lines) return b.lines - a.lines;
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

function toPosixRelative(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

function walkSourceFiles(dir, extensionSet, ignoredDirs, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) continue;
      walkSourceFiles(fullPath, extensionSet, ignoredDirs, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (extensionSet.has(ext)) out.push(fullPath);
    }
  }
}

export function scanSourceLines({
  rootDir = REPO_ROOT,
  roots = DEFAULT_ROOTS,
  maxLines = DEFAULT_MAX_LINES,
  extensions = DEFAULT_EXTENSIONS,
  ignoredDirs = IGNORED_DIRS,
} = {}) {
  const extensionSet = new Set(extensions.map((ext) => ext.toLowerCase()));
  const ignoredSet = ignoredDirs instanceof Set ? ignoredDirs : new Set(ignoredDirs);
  const seen = new Set();
  const files = [];

  for (const root of roots) {
    const absoluteRoot = path.resolve(rootDir, root);
    if (!fs.existsSync(absoluteRoot)) continue;
    const stat = fs.statSync(absoluteRoot);
    const discovered = [];
    if (stat.isDirectory()) {
      walkSourceFiles(absoluteRoot, extensionSet, ignoredSet, discovered);
    } else if (stat.isFile()) {
      const ext = path.extname(absoluteRoot).toLowerCase();
      if (extensionSet.has(ext)) discovered.push(absoluteRoot);
    }

    for (const absoluteFile of discovered) {
      const relativeFile = toPosixRelative(rootDir, absoluteFile);
      if (seen.has(relativeFile)) continue;
      seen.add(relativeFile);
      const content = fs.readFileSync(absoluteFile, "utf8");
      files.push({
        file: relativeFile,
        lines: countLines(content),
      });
    }
  }

  files.sort(compareByLinesDesc);
  const violations = files.filter((entry) => entry.lines > maxLines);
  const maxFile = files.length > 0 ? files[0] : null;

  return {
    ok: violations.length === 0,
    maxLines,
    roots: [...roots],
    scannedFiles: files.length,
    maxFile,
    violations,
  };
}

export function formatReport(result) {
  if (result.ok) {
    const maxSummary = result.maxFile
      ? `${result.maxFile.lines} lines in ${result.maxFile.file}`
      : "none";
    return `[check-source-lines] OK: scanned ${result.scannedFiles} file(s) (max: ${maxSummary}, limit: ${result.maxLines})`;
  }

  const header = `[check-source-lines] FAIL: ${result.violations.length} file(s) exceed ${result.maxLines} lines (scanned ${result.scannedFiles} file(s))`;
  const lines = result.violations.map(
    (entry) => `  ${String(entry.lines).padStart(5, " ")} lines  ${entry.file}`,
  );
  return [header, ...lines].join("\n");
}

function normalizeRealPath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isMainModule(metaUrl = import.meta.url, entryArg = process.argv[1]) {
  if (!entryArg) return false;
  const current = normalizeRealPath(fileURLToPath(metaUrl));
  const entry = normalizeRealPath(entryArg);
  return process.platform === "win32"
    ? current.toLowerCase() === entry.toLowerCase()
    : current === entry;
}

export function runCli(argv = process.argv.slice(2), { rootDir = REPO_ROOT } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[check-source-lines] ${message}`);
    console.error(USAGE);
    return 2;
  }

  const result = scanSourceLines({
    rootDir,
    roots: options.roots,
    maxLines: options.maxLines,
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(formatReport(result));
  } else {
    console.error(formatReport(result));
  }

  return result.ok ? 0 : 1;
}

if (isMainModule()) {
  process.exit(runCli());
}
