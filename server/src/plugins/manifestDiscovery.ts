import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { clipSwarmText, redactSwarmText } from "../agySwarm/firewall.js";
import {
  MAX_MANIFEST_BYTES,
  MAX_PLUGIN_DIRS,
  PLUGIN_SCHEMA_VERSION,
  SUPPORTED_PLUGIN_SCHEMAS,
  sanitizeDirName,
  validatePluginManifest,
} from "./schema.js";
import { buildPluginCatalog } from "./starterCatalog.js";
import type {
  PluginDiagnostic,
  PluginDiagnosticCode,
  PluginManifestSummary,
  PluginTextSanitizer,
  PluginsDiscoveryResponse,
} from "./types.js";

export {
  MAX_LINKS_GROUP,
  MAX_MANIFEST_BYTES,
  MAX_PLUGIN_DIRS,
  MAX_PROMPT_TEMPLATES,
  MAX_STATUS_WIDGETS,
  MAX_SUGGESTED_CHECKS,
  MAX_WORKFLOW_PRESETS,
  PLUGIN_CAPABILITIES,
  PLUGIN_CAPABILITIES_V1,
  PLUGIN_CAPABILITIES_V2_ONLY,
  PLUGIN_ENTRY_SLOTS,
  PLUGIN_ID_RE,
  PLUGIN_QUICK_ACTIONS,
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
  PLUGIN_SCHEMA_VERSION,
  PLUGIN_STATUS_WIDGET_SOURCES,
  PLUGIN_TARGET_PROVIDERS,
  RESERVED_PLUGIN_IDS,
  SUPPORTED_PLUGIN_SCHEMAS,
  isValidPluginId,
  sanitizeDirName,
  validatePluginManifest,
  validateSafeHttpsUrl,
} from "./schema.js";

export {
  STARTER_CATALOG_IDS,
  buildPluginCatalog,
  findStarterCatalogManifest,
  listStarterCatalogManifests,
  type StarterCatalogId,
} from "./starterCatalog.js";

export type {
  PluginCapability,
  PluginCatalogEntry,
  PluginDeleteResponse,
  PluginDiagnostic,
  PluginDiagnosticCode,
  PluginEntrySlot,
  PluginInstallResponse,
  PluginLinkItem,
  PluginManifestSummary,
  PluginPromptTemplate,
  PluginQuickAction,
  PluginsDiscoveryResponse,
  PluginSchemaVersion,
  PluginStatusWidget,
  PluginStatusWidgetSource,
  PluginTargetProvider,
  PluginTextSanitizer,
  PluginValidateResponse,
  PluginValidationIssue,
  PluginWorkflowPreset,
  ValidatePluginManifestOptions,
} from "./types.js";

/**
 * ADR 0025 §1 & ADR 0027: Declarative, strictly fail-closed local plugin
 * manifest discovery (`${CODEX_HUB_DATA}/plugins/<dir>/plugin.json`).
 *
 * Never executes code, never imports or spawns anything from plugin directories,
 * never touches credentials or SecretBundle stores, and never exposes absolute
 * local paths in responses or diagnostics.
 */

export const SERVER_PLUGIN_TEXT_SANITIZER: PluginTextSanitizer = {
  redact: redactSwarmText,
  clip: clipSwarmText,
};

export interface DiscoverLocalPluginsOptions {
  dataDir?: string;
  now?: number;
}

export function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function hasUnsafeDirName(name: string): boolean {
  return (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  );
}

export function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
):
  | { ok: true; text: string }
  | { ok: false; code: "manifest_too_large" | "manifest_read_error" | "not_regular_file" } {
  let fd: number | null = null;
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

export type ValidateManifestResult =
  | { ok: true; manifest: PluginManifestSummary }
  | { ok: false; code: PluginDiagnosticCode; detail: string };

export function validatePluginManifestObject(
  raw: unknown,
  dirName: string,
): ValidateManifestResult {
  const result = validatePluginManifest(raw, {
    dirName,
    sanitizer: SERVER_PLUGIN_TEXT_SANITIZER,
  });
  if (result.valid && result.plugin) {
    return { ok: true, manifest: result.plugin };
  }
  const first = result.errors[0];
  return {
    ok: false,
    code: first?.code ?? "invalid_json",
    detail: first?.message ?? "Manifest validation failed",
  };
}

function emptyDiscoveryResponse(
  scannedAt: number,
  diagnostics: PluginDiagnostic[] = [],
): PluginsDiscoveryResponse {
  return {
    schemaVersion: PLUGIN_SCHEMA_VERSION,
    supportedSchemas: SUPPORTED_PLUGIN_SCHEMAS,
    plugins: [],
    diagnostics,
    catalog: buildPluginCatalog(new Set<string>()),
    scannedAt,
  };
}

export function discoverLocalPlugins(
  options: DiscoverLocalPluginsOptions = {},
): PluginsDiscoveryResponse {
  const dataDir = path.resolve(options.dataDir ?? env.dataDir);
  const scannedAt = options.now ?? Date.now();
  const pluginsRoot = path.join(dataDir, "plugins");

  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(pluginsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyDiscoveryResponse(scannedAt);
    }
    return emptyDiscoveryResponse(scannedAt, [
      {
        dirName: "<root>",
        code: "plugins_root_invalid",
        detail: "Unable to inspect plugins directory",
      },
    ]);
  }

  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return emptyDiscoveryResponse(scannedAt, [
      {
        dirName: "<root>",
        code: "plugins_root_invalid",
        detail: "Plugins root must be a regular directory",
      },
    ]);
  }

  let realPluginsRoot: string;
  try {
    realPluginsRoot = fs.realpathSync(pluginsRoot);
  } catch {
    return emptyDiscoveryResponse(scannedAt, [
      {
        dirName: "<root>",
        code: "plugins_root_invalid",
        detail: "Unable to resolve plugins root directory",
      },
    ]);
  }

  let rawEntries: fs.Dirent[];
  try {
    rawEntries = fs
      .readdirSync(realPluginsRoot, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return emptyDiscoveryResponse(scannedAt, [
      {
        dirName: "<root>",
        code: "plugins_root_invalid",
        detail: "Unable to enumerate plugins directory",
      },
    ]);
  }

  const diagnostics: PluginDiagnostic[] = [];
  const candidates: PluginManifestSummary[] = [];

  let scannedDirs = 0;
  let exceededDirCap = false;

  for (const entry of rawEntries) {
    const safeName = sanitizeDirName(entry.name, SERVER_PLUGIN_TEXT_SANITIZER);
    if (hasUnsafeDirName(entry.name)) {
      diagnostics.push({
        dirName: safeName,
        code: "invalid_directory_name",
        detail: "Plugin directory name contains disallowed path segments",
      });
      continue;
    }

    const entryPath = path.join(realPluginsRoot, entry.name);
    let entryLstat: fs.Stats;
    try {
      entryLstat = fs.lstatSync(entryPath);
    } catch {
      diagnostics.push({
        dirName: safeName,
        code: "manifest_read_error",
        detail: "Could not inspect plugin directory entry",
      });
      continue;
    }

    if (entryLstat.isSymbolicLink()) {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "Symbolic links are rejected in the plugins directory",
      });
      continue;
    }

    if (!entryLstat.isDirectory()) continue;

    scannedDirs += 1;
    if (scannedDirs > MAX_PLUGIN_DIRS) {
      exceededDirCap = true;
      continue;
    }

    let realDirPath: string;
    try {
      realDirPath = fs.realpathSync(entryPath);
    } catch {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "Plugin directory could not be resolved safely",
      });
      continue;
    }
    if (!isInsideRoot(realPluginsRoot, realDirPath)) {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "Plugin directory escapes the controlled plugins root",
      });
      continue;
    }

    const manifestPath = path.join(realDirPath, "plugin.json");
    let manifestLstat: fs.Stats;
    try {
      manifestLstat = fs.lstatSync(manifestPath);
    } catch (error) {
      diagnostics.push({
        dirName: safeName,
        code: (error as NodeJS.ErrnoException).code === "ENOENT" ? "manifest_missing" : "manifest_read_error",
        detail:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "plugin.json was not found in plugin directory"
            : "Unable to inspect plugin.json",
      });
      continue;
    }

    if (manifestLstat.isSymbolicLink()) {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "Symbolic links are rejected for plugin.json",
      });
      continue;
    }
    if (!manifestLstat.isFile()) {
      diagnostics.push({
        dirName: safeName,
        code: "not_regular_file",
        detail: "plugin.json must be a regular file",
      });
      continue;
    }

    let realManifestPath: string;
    try {
      realManifestPath = fs.realpathSync(manifestPath);
    } catch {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "plugin.json could not be resolved safely",
      });
      continue;
    }
    if (!isInsideRoot(realPluginsRoot, realManifestPath)) {
      diagnostics.push({
        dirName: safeName,
        code: "symlink_escape",
        detail: "plugin.json escapes the controlled plugins root",
      });
      continue;
    }

    if (manifestLstat.size > MAX_MANIFEST_BYTES) {
      diagnostics.push({
        dirName: safeName,
        code: "manifest_too_large",
        detail: `plugin.json exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
      });
      continue;
    }

    const read = readBoundedRegularFile(realManifestPath, MAX_MANIFEST_BYTES);
    if (!read.ok) {
      diagnostics.push({
        dirName: safeName,
        code: read.code,
        detail:
          read.code === "manifest_too_large"
            ? `plugin.json exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
            : read.code === "not_regular_file"
              ? "plugin.json must be a regular file"
              : "Failed to read plugin.json",
      });
      continue;
    }

    let parsed: unknown;
    try {
      parsed = parseJsonStripBom(read.text);
    } catch {
      diagnostics.push({
        dirName: safeName,
        code: "invalid_json",
        detail: "plugin.json is not valid JSON",
      });
      continue;
    }

    const validated = validatePluginManifestObject(parsed, safeName);
    if (!validated.ok) {
      diagnostics.push({
        dirName: safeName,
        code: validated.code,
        detail: validated.detail,
      });
      continue;
    }
    candidates.push(validated.manifest);
  }

  if (exceededDirCap) {
    diagnostics.push({
      dirName: "<root>",
      code: "directory_limit_exceeded",
      detail: `Skipped plugin directories beyond the ${MAX_PLUGIN_DIRS}-directory cap`,
    });
  }

  const byId = new Map<string, PluginManifestSummary[]>();
  for (const candidate of candidates) {
    const group = byId.get(candidate.id) ?? [];
    group.push(candidate);
    byId.set(candidate.id, group);
  }

  const plugins: PluginManifestSummary[] = [];
  for (const [id, group] of byId.entries()) {
    if (group.length > 1) {
      for (const item of group) {
        diagnostics.push({
          dirName: item.dirName,
          code: "duplicate_id",
          detail: `Plugin id "${id}" is declared by multiple directories and was rejected`,
        });
      }
      continue;
    }
    plugins.push(group[0]!);
  }

  plugins.sort((a, b) => a.id.localeCompare(b.id));
  diagnostics.sort((a, b) =>
    a.dirName !== b.dirName ? a.dirName.localeCompare(b.dirName) : a.code.localeCompare(b.code),
  );

  const installedIds = new Set(plugins.map((plugin) => plugin.id));
  return {
    schemaVersion: PLUGIN_SCHEMA_VERSION,
    supportedSchemas: SUPPORTED_PLUGIN_SCHEMAS,
    plugins,
    diagnostics,
    catalog: buildPluginCatalog(installedIds),
    scannedAt,
  };
}
