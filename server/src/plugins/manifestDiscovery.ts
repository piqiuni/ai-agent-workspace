import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";
import { clipSwarmText, redactSwarmText } from "../agySwarm/firewall.js";

/**
 * ADR 0025 §1: Declarative, strictly read-only local plugin manifest discovery.
 *
 * Scans `${CODEX_HUB_DATA}/plugins/<dir>/plugin.json` fail-closed. Never runs
 * code, never imports or spawns anything from plugin directories, never touches
 * credentials or SecretBundle stores, and never exposes absolute local paths.
 */

export const PLUGIN_SCHEMA_VERSION = "sovrel-plugin-v1" as const;
export const MAX_PLUGIN_DIRS = 64;
export const MAX_MANIFEST_BYTES = 16 * 1024;

export const PLUGIN_ENTRY_SLOTS = ["extensions", "collab"] as const;
export type PluginEntrySlot = (typeof PLUGIN_ENTRY_SLOTS)[number];

export const PLUGIN_CAPABILITIES = [
  "readonly-panel",
  "external-link",
  "quick-action",
] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export const PLUGIN_QUICK_ACTIONS = [
  "open-sessions",
  "open-orchestrate",
  "open-nodes",
  "open-collab",
  "open-workers",
  "open-inbox",
  "open-settings",
] as const;
export type PluginQuickAction = (typeof PLUGIN_QUICK_ACTIONS)[number];

export const RESERVED_PLUGIN_IDS = new Set<string>([
  "sessions",
  "orchestrate",
  "nodes",
  "extensions",
]);

const ALLOWED_TOP_LEVEL_KEYS = new Set<string>([
  "schemaVersion",
  "id",
  "version",
  "displayName",
  "description",
  "entrySlot",
  "capabilities",
  "panelSummary",
  "externalUrl",
  "externalLabel",
  "quickAction",
  "quickActionLabel",
]);

const ALLOWED_ENTRY_SLOTS = new Set<string>(PLUGIN_ENTRY_SLOTS);
const ALLOWED_CAPABILITIES = new Set<string>(PLUGIN_CAPABILITIES);
const ALLOWED_QUICK_ACTIONS = new Set<string>(PLUGIN_QUICK_ACTIONS);

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,47}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export type PluginDiagnosticCode =
  | "plugins_root_invalid"
  | "directory_limit_exceeded"
  | "invalid_directory_name"
  | "symlink_escape"
  | "not_regular_file"
  | "manifest_missing"
  | "manifest_too_large"
  | "manifest_read_error"
  | "invalid_json"
  | "unknown_field"
  | "invalid_schema_version"
  | "invalid_id"
  | "reserved_id"
  | "duplicate_id"
  | "invalid_version"
  | "invalid_display_name"
  | "invalid_description"
  | "invalid_entry_slot"
  | "unknown_capability"
  | "invalid_capabilities"
  | "invalid_external_url"
  | "invalid_quick_action"
  | "invalid_optional_field";

export interface PluginManifestSummary {
  schemaVersion: typeof PLUGIN_SCHEMA_VERSION;
  id: string;
  version: string;
  displayName: string;
  description: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  panelSummary: string | null;
  externalUrl: string | null;
  externalLabel: string | null;
  quickAction: PluginQuickAction | null;
  quickActionLabel: string | null;
  dirName: string;
}

export interface PluginDiagnostic {
  dirName: string;
  code: PluginDiagnosticCode;
  detail: string;
}

export interface PluginsDiscoveryResponse {
  schemaVersion: typeof PLUGIN_SCHEMA_VERSION;
  plugins: PluginManifestSummary[];
  diagnostics: PluginDiagnostic[];
  scannedAt: number;
}

export interface DiscoverLocalPluginsOptions {
  dataDir?: string;
  now?: number;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function sanitizeDirName(raw: string): string {
  const safe = raw.replace(/[\u0000-\u001f\u007f-\u009f\\/]/g, "_").trim();
  return clipSwarmText(safe || "<unknown>", 64).text;
}

function hasUnsafeDirName(name: string): boolean {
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

function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
):
  | { ok: true; text: string }
  | { ok: false; code: "manifest_too_large" | "manifest_read_error" | "not_regular_file" } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: "not_regular_file" };
    }
    if (stat.size > maxBytes) {
      return { ok: false, code: "manifest_too_large" };
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      return { ok: false, code: "manifest_too_large" };
    }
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

function validateSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
}

function sanitizeTextField(value: string, maxChars: number): string {
  const cleaned = redactSwarmText(value).trim();
  return clipSwarmText(cleaned, maxChars).text;
}

function validateOptionalText(
  value: unknown,
  maxChars: number,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) {
    return { ok: false };
  }
  const trimmed = value.trim();
  if (trimmed.length > maxChars) return { ok: false };
  if (!trimmed) return { ok: true, value: null };
  return { ok: true, value: sanitizeTextField(trimmed, maxChars) };
}

type ValidateManifestResult =
  | { ok: true; manifest: PluginManifestSummary }
  | { ok: false; code: PluginDiagnosticCode; detail: string };

export function validatePluginManifestObject(
  raw: unknown,
  dirName: string,
): ValidateManifestResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      code: "invalid_json",
      detail: "Manifest must be a JSON object",
    };
  }
  const record = raw as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        code: "unknown_field",
        detail: `Unknown top-level field "${clipSwarmText(sanitizeDirName(key), 40).text}" is not allowed`,
      };
    }
  }

  if (record.schemaVersion !== PLUGIN_SCHEMA_VERSION) {
    return {
      ok: false,
      code: "invalid_schema_version",
      detail: `schemaVersion must equal "${PLUGIN_SCHEMA_VERSION}"`,
    };
  }

  if (typeof record.id !== "string" || !PLUGIN_ID_RE.test(record.id)) {
    return {
      ok: false,
      code: "invalid_id",
      detail: "id must match ^[a-z0-9][a-z0-9-_]{1,47}$",
    };
  }
  if (RESERVED_PLUGIN_IDS.has(record.id)) {
    return {
      ok: false,
      code: "reserved_id",
      detail: `id "${record.id}" conflicts with a built-in activity domain`,
    };
  }

  if (
    typeof record.version !== "string" ||
    record.version.length === 0 ||
    record.version.length > 32 ||
    !SEMVER_RE.test(record.version)
  ) {
    return {
      ok: false,
      code: "invalid_version",
      detail: "version must be a valid semver string (<= 32 chars)",
    };
  }

  if (
    typeof record.displayName !== "string" ||
    CONTROL_CHAR_RE.test(record.displayName) ||
    record.displayName.trim().length === 0 ||
    record.displayName.trim().length > 64
  ) {
    return {
      ok: false,
      code: "invalid_display_name",
      detail: "displayName must be a non-empty string (<= 64 chars)",
    };
  }

  if (
    typeof record.description !== "string" ||
    CONTROL_CHAR_RE.test(record.description) ||
    record.description.trim().length > 240
  ) {
    return {
      ok: false,
      code: "invalid_description",
      detail: "description must be a string (<= 240 chars)",
    };
  }

  if (
    typeof record.entrySlot !== "string" ||
    !ALLOWED_ENTRY_SLOTS.has(record.entrySlot)
  ) {
    return {
      ok: false,
      code: "invalid_entry_slot",
      detail: 'entrySlot must be "extensions" or "collab"',
    };
  }

  if (!Array.isArray(record.capabilities) || record.capabilities.length === 0) {
    return {
      ok: false,
      code: "invalid_capabilities",
      detail: "capabilities must be a non-empty array",
    };
  }

  const capabilities: PluginCapability[] = [];
  const seenCaps = new Set<string>();
  for (const item of record.capabilities) {
    if (typeof item !== "string") {
      return {
        ok: false,
        code: "invalid_capabilities",
        detail: "capabilities must contain only strings",
      };
    }
    if (!ALLOWED_CAPABILITIES.has(item)) {
      return {
        ok: false,
        code: "unknown_capability",
        detail: `Unknown capability "${clipSwarmText(sanitizeDirName(item), 40).text}"`,
      };
    }
    if (seenCaps.has(item)) {
      return {
        ok: false,
        code: "invalid_capabilities",
        detail: "capabilities must not contain duplicates",
      };
    }
    seenCaps.add(item);
    capabilities.push(item as PluginCapability);
  }

  let externalUrl: string | null = null;
  if (record.externalUrl !== undefined && record.externalUrl !== null) {
    if (!seenCaps.has("external-link")) {
      return {
        ok: false,
        code: "invalid_external_url",
        detail: 'externalUrl requires the "external-link" capability',
      };
    }
    const validated = validateSafeHttpsUrl(record.externalUrl);
    if (!validated) {
      return {
        ok: false,
        code: "invalid_external_url",
        detail: "externalUrl must be a valid https:// URL without embedded credentials",
      };
    }
    externalUrl = validated;
  }

  const externalLabel = validateOptionalText(record.externalLabel, 64);
  if (!externalLabel.ok || (externalLabel.value && !seenCaps.has("external-link"))) {
    return {
      ok: false,
      code: "invalid_optional_field",
      detail: 'externalLabel must be a string (<= 64 chars) with "external-link" capability',
    };
  }

  let quickAction: PluginQuickAction | null = null;
  if (record.quickAction !== undefined && record.quickAction !== null) {
    if (!seenCaps.has("quick-action")) {
      return {
        ok: false,
        code: "invalid_quick_action",
        detail: 'quickAction requires the "quick-action" capability',
      };
    }
    if (
      typeof record.quickAction !== "string" ||
      !ALLOWED_QUICK_ACTIONS.has(record.quickAction)
    ) {
      return {
        ok: false,
        code: "invalid_quick_action",
        detail: "quickAction must be a whitelisted built-in navigation action",
      };
    }
    quickAction = record.quickAction as PluginQuickAction;
  }

  const quickActionLabel = validateOptionalText(record.quickActionLabel, 64);
  if (!quickActionLabel.ok || (quickActionLabel.value && !seenCaps.has("quick-action"))) {
    return {
      ok: false,
      code: "invalid_optional_field",
      detail: 'quickActionLabel must be a string (<= 64 chars) with "quick-action" capability',
    };
  }

  const panelSummary = validateOptionalText(record.panelSummary, 400);
  if (!panelSummary.ok || (panelSummary.value && !seenCaps.has("readonly-panel"))) {
    return {
      ok: false,
      code: "invalid_optional_field",
      detail: 'panelSummary must be a string (<= 400 chars) with "readonly-panel" capability',
    };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      id: record.id,
      version: record.version,
      displayName: sanitizeTextField(record.displayName, 64),
      description: sanitizeTextField(record.description, 240),
      entrySlot: record.entrySlot as PluginEntrySlot,
      capabilities,
      panelSummary: panelSummary.value,
      externalUrl,
      externalLabel: externalLabel.value,
      quickAction,
      quickActionLabel: quickActionLabel.value,
      dirName: sanitizeDirName(dirName),
    },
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
      return {
        schemaVersion: PLUGIN_SCHEMA_VERSION,
        plugins: [],
        diagnostics: [],
        scannedAt,
      };
    }
    return {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      plugins: [],
      diagnostics: [
        {
          dirName: "<root>",
          code: "plugins_root_invalid",
          detail: "Unable to inspect plugins directory",
        },
      ],
      scannedAt,
    };
  }

  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      plugins: [],
      diagnostics: [
        {
          dirName: "<root>",
          code: "plugins_root_invalid",
          detail: "Plugins root must be a regular directory",
        },
      ],
      scannedAt,
    };
  }

  let realPluginsRoot: string;
  try {
    realPluginsRoot = fs.realpathSync(pluginsRoot);
  } catch {
    return {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      plugins: [],
      diagnostics: [
        {
          dirName: "<root>",
          code: "plugins_root_invalid",
          detail: "Unable to resolve plugins root directory",
        },
      ],
      scannedAt,
    };
  }

  let rawEntries: fs.Dirent[];
  try {
    rawEntries = fs
      .readdirSync(realPluginsRoot, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      plugins: [],
      diagnostics: [
        {
          dirName: "<root>",
          code: "plugins_root_invalid",
          detail: "Unable to enumerate plugins directory",
        },
      ],
      scannedAt,
    };
  }

  const diagnostics: PluginDiagnostic[] = [];
  const candidates: PluginManifestSummary[] = [];

  let scannedDirs = 0;
  let exceededDirCap = false;

  for (const entry of rawEntries) {
    const safeName = sanitizeDirName(entry.name);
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

    if (!entryLstat.isDirectory()) {
      continue;
    }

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
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        diagnostics.push({
          dirName: safeName,
          code: "manifest_missing",
          detail: "plugin.json was not found in plugin directory",
        });
      } else {
        diagnostics.push({
          dirName: safeName,
          code: "manifest_read_error",
          detail: "Unable to inspect plugin.json",
        });
      }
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
      parsed = JSON.parse(read.text);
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
    a.dirName !== b.dirName
      ? a.dirName.localeCompare(b.dirName)
      : a.code.localeCompare(b.code),
  );

  return {
    schemaVersion: PLUGIN_SCHEMA_VERSION,
    plugins,
    diagnostics,
    scannedAt,
  };
}
