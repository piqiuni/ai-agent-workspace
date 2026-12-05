#!/usr/bin/env node
// ADR 0027 §6: Offline declarative plugin manifest validator CLI.
// Shares single-source-of-truth schema rules directly with Gateway (`server/src/plugins/schema.ts`).
// Usage: node scripts/validate-plugin.mjs <file-or-dir> [--json]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_MANIFEST_BYTES,
  sanitizeDirName,
  validatePluginManifest,
} from "../server/src/plugins/schema.ts";

const USAGE = "usage: node scripts/validate-plugin.mjs <file-or-dir> [--json]";

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function readBoundedRegularFile(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: "not_regular_file" };
    if (stat.size > maxBytes) return { ok: false, code: "manifest_too_large" };
    const buf = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) return { ok: false, code: "manifest_too_large" };
    return { ok: true, text: buf.subarray(0, offset).toString("utf8") };
  } catch {
    return { ok: false, code: "manifest_read_error" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function failSingle(code, message, issuePath = "$") {
  return {
    valid: false,
    errors: [{ path: issuePath, code, message }],
  };
}

export function parseArgs(argv = process.argv.slice(2)) {
  let target = null;
  let json = false;

  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown argument: ${arg}`);
    }
    if (target !== null) {
      throw new Error(`unexpected extra argument: ${arg}`);
    }
    target = arg;
  }

  if (!target) {
    throw new Error("missing required <file-or-dir> path");
  }

  return { target, json };
}

export function validatePluginPath(inputPath) {
  const resolvedInput = path.resolve(inputPath);
  let targetLstat;
  try {
    targetLstat = fs.lstatSync(resolvedInput);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return failSingle("manifest_missing", "Target plugin path was not found");
    }
    return failSingle("manifest_read_error", "Unable to inspect target plugin path");
  }

  if (targetLstat.isSymbolicLink()) {
    return failSingle("symlink_escape", "Symbolic links are rejected for plugin validation");
  }

  let manifestPath = resolvedInput;
  let dirLabel = path.basename(path.dirname(resolvedInput)) || "<file>";

  if (targetLstat.isDirectory()) {
    let realDir;
    try {
      realDir = fs.realpathSync(resolvedInput);
    } catch {
      return failSingle("symlink_escape", "Plugin directory could not be resolved safely");
    }
    dirLabel = path.basename(realDir) || "<dir>";
    manifestPath = path.join(realDir, "plugin.json");

    let manifestLstat;
    try {
      manifestLstat = fs.lstatSync(manifestPath);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return failSingle("manifest_missing", "plugin.json was not found in plugin directory");
      }
      return failSingle("manifest_read_error", "Unable to inspect plugin.json");
    }

    if (manifestLstat.isSymbolicLink()) {
      return failSingle("symlink_escape", "Symbolic links are rejected for plugin.json");
    }
    if (!manifestLstat.isFile()) {
      return failSingle("not_regular_file", "plugin.json must be a regular file");
    }

    let realManifest;
    try {
      realManifest = fs.realpathSync(manifestPath);
    } catch {
      return failSingle("symlink_escape", "plugin.json could not be resolved safely");
    }
    if (!isInsideRoot(realDir, realManifest)) {
      return failSingle("symlink_escape", "plugin.json escapes the plugin directory");
    }
    manifestPath = realManifest;
  } else if (!targetLstat.isFile()) {
    return failSingle("not_regular_file", "Plugin manifest target must be a regular file or directory");
  }

  const read = readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
  if (!read.ok) {
    if (read.code === "manifest_too_large") {
      return failSingle(
        "manifest_too_large",
        `plugin.json exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
      );
    }
    if (read.code === "not_regular_file") {
      return failSingle("not_regular_file", "plugin.json must be a regular file");
    }
    return failSingle("manifest_read_error", "Failed to read plugin.json");
  }

  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return failSingle("invalid_json", "plugin.json is not valid JSON");
  }

  return validatePluginManifest(parsed, {
    dirName: sanitizeDirName(dirLabel),
  });
}

export function formatHumanResult(result) {
  if (result.valid && result.plugin) {
    const p = result.plugin;
    return [
      `[validate-plugin] OK`,
      `  id: ${p.id}`,
      `  schemaVersion: ${p.schemaVersion}`,
      `  entrySlot: ${p.entrySlot}`,
      `  capabilities: ${p.capabilities.join(", ")}`,
    ].join("\n");
  }

  const lines = [
    `[validate-plugin] FAIL (${result.errors.length} issue${result.errors.length === 1 ? "" : "s"})`,
  ];
  for (const issue of result.errors) {
    lines.push(`  - [${issue.code}] ${issue.path}: ${issue.message}`);
  }
  return lines.join("\n");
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

export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: (line) => console.log(line), stderr: (line) => console.error(line) },
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`[validate-plugin] ${message}`);
    io.stderr(USAGE);
    return 2;
  }

  const result = validatePluginPath(options.target);
  if (options.json) {
    io.stdout(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    io.stdout(formatHumanResult(result));
  } else {
    io.stderr(formatHumanResult(result));
  }
  return result.valid ? 0 : 1;
}

if (isMainModule()) {
  process.exit(runCli());
}
