import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import {
  SERVER_PLUGIN_TEXT_SANITIZER,
  hasUnsafeDirName,
  isInsideRoot,
  readBoundedRegularFile,
} from "./manifestDiscovery.js";
import {
  MAX_MANIFEST_BYTES,
  MAX_PLUGIN_DIRS,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
  isValidPluginId,
  sanitizeDirName,
  validatePluginManifest,
} from "./schema.js";
import { findStarterCatalogManifest } from "./starterCatalog.js";
import type {
  PluginDeleteResponse,
  PluginInstallResponse,
  PluginManifestSummary,
  PluginValidateResponse,
} from "./types.js";

/**
 * ADR 0027 §4: Controlled local plugin lifecycle store.
 *
 * All disk mutations are strictly fenced inside `${CODEX_HUB_DATA}/plugins/<safe-id>/plugin.json`,
 * use `lstat` + `realpath` symlink checks, enforce the 64-directory and 16 KiB caps,
 * write atomically via same-directory temp file + rename, and never leak absolute paths.
 */

export interface PluginStoreOptions {
  dataDir?: string;
}

export interface InstallPluginInput {
  catalogId?: string;
  manifest?: unknown;
  overwrite?: boolean;
}

export class PluginStoreError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PluginStoreError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function buildCanonicalManifest(
  summary: PluginManifestSummary,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    schemaVersion: summary.schemaVersion,
    id: summary.id,
    version: summary.version,
    displayName: summary.displayName,
    description: summary.description,
    entrySlot: summary.entrySlot,
    capabilities: [...summary.capabilities],
  };
  if (summary.panelSummary !== null) out.panelSummary = summary.panelSummary;
  if (summary.externalUrl !== null) out.externalUrl = summary.externalUrl;
  if (summary.externalLabel !== null) out.externalLabel = summary.externalLabel;
  if (summary.quickAction !== null) out.quickAction = summary.quickAction;
  if (summary.quickActionLabel !== null) out.quickActionLabel = summary.quickActionLabel;
  if (
    summary.schemaVersion === PLUGIN_SCHEMA_V2 ||
    summary.schemaVersion === PLUGIN_SCHEMA_V3
  ) {
    if (summary.capabilities.includes("prompt-templates")) {
      out.promptTemplates = summary.promptTemplates.map((item) => ({
        id: item.id,
        title: item.title,
        ...(item.description !== null ? { description: item.description } : {}),
        ...(item.category !== null ? { category: item.category } : {}),
        targetProvider: item.targetProvider,
        prompt: item.prompt,
      }));
    }
    if (summary.capabilities.includes("workflow-presets")) {
      out.workflowPresets = summary.workflowPresets.map((item) => ({
        id: item.id,
        title: item.title,
        ...(item.description !== null ? { description: item.description } : {}),
        role: item.role,
        instructions: item.instructions,
        ...(item.suggestedChecks.length > 0
          ? { suggestedChecks: [...item.suggestedChecks] }
          : {}),
      }));
    }
    if (summary.capabilities.includes("status-widgets")) {
      out.statusWidgets = summary.statusWidgets.map((item) => ({
        id: item.id,
        title: item.title,
        source: item.source,
        ...(item.subtitle !== null ? { subtitle: item.subtitle } : {}),
      }));
    }
    if (summary.capabilities.includes("links-group")) {
      out.links = summary.links.map((item) => ({
        label: item.label,
        url: item.url,
        ...(item.description !== null ? { description: item.description } : {}),
      }));
    }
    if (summary.schemaVersion === PLUGIN_SCHEMA_V3) {
      if (summary.requires !== null) {
        out.requires = {
          minHostApiVersion: summary.requires.minHostApiVersion,
          contracts: { ...summary.requires.contracts },
        };
      }
      out.permissions = [...summary.permissions];
      if (summary.capabilities.includes("project-pages")) {
        out.projectPages = summary.projectPages.map((item) => ({
          id: item.id,
          title: item.title,
          ...(item.description !== null ? { description: item.description } : {}),
          slot: item.slot,
        }));
      }
      if (summary.capabilities.includes("task-fields")) {
        out.taskFields = summary.taskFields.map((item) => ({
          id: item.id,
          label: item.label,
          ...(item.description !== null ? { description: item.description } : {}),
          valueType: item.valueType,
          ...(item.enumOptions.length > 0 ? { enumOptions: [...item.enumOptions] } : {}),
        }));
      }
      if (summary.capabilities.includes("artifact-types")) {
        out.artifactTypes = summary.artifactTypes.map((item) => ({
          id: item.id,
          title: item.title,
          ...(item.description !== null ? { description: item.description } : {}),
          acceptedLocatorKinds: [...item.acceptedLocatorKinds],
        }));
      }
      if (summary.capabilities.includes("project-quick-actions")) {
        out.projectQuickActions = summary.projectQuickActions.map((item) => ({
          id: item.id,
          label: item.label,
          action: item.action,
        }));
      }
    }
  }
  return out;
}

export function validatePluginPayload(rawManifest: unknown): PluginValidateResponse {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(rawManifest);
  } catch {
    return {
      valid: false,
      errors: [{ path: "$", code: "invalid_json", message: "Manifest must be valid JSON" }],
    };
  }
  if (serialized === undefined) {
    return {
      valid: false,
      errors: [{ path: "$", code: "invalid_json", message: "Manifest must be a JSON object" }],
    };
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_MANIFEST_BYTES) {
    return {
      valid: false,
      errors: [
        {
          path: "$",
          code: "manifest_too_large",
          message: `Manifest exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
        },
      ],
    };
  }
  return validatePluginManifest(rawManifest, {
    sanitizer: SERVER_PLUGIN_TEXT_SANITIZER,
  });
}

function resolvePluginsRootPath(options: PluginStoreOptions): string {
  const dataDir = path.resolve(options.dataDir ?? env.dataDir);
  return path.join(dataDir, "plugins");
}

function ensureSafePluginsRoot(pluginsRoot: string): string {
  let rootLstat: fs.Stats | null = null;
  try {
    rootLstat = fs.lstatSync(pluginsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new PluginStoreError(400, "plugins_root_invalid", "Unable to inspect plugins directory");
    }
  }

  if (!rootLstat) {
    try {
      fs.mkdirSync(pluginsRoot, { recursive: true, mode: 0o700 });
      rootLstat = fs.lstatSync(pluginsRoot);
    } catch {
      throw new PluginStoreError(500, "plugins_root_invalid", "Unable to initialize plugins directory");
    }
  }

  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new PluginStoreError(400, "plugins_root_invalid", "Plugins root must be a regular directory");
  }

  try {
    return fs.realpathSync(pluginsRoot);
  } catch {
    throw new PluginStoreError(400, "plugins_root_invalid", "Unable to resolve plugins root directory");
  }
}

function inspectExistingPluginsRoot(
  realPluginsRoot: string,
  targetId: string,
): { regularDirCount: number; conflictingDirName: string | null } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realPluginsRoot, { withFileTypes: true });
  } catch {
    throw new PluginStoreError(400, "plugins_root_invalid", "Unable to enumerate plugins directory");
  }

  let regularDirCount = 0;
  let conflictingDirName: string | null = null;

  for (const entry of entries) {
    if (hasUnsafeDirName(entry.name)) continue;
    const entryPath = path.join(realPluginsRoot, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    regularDirCount += 1;

    if (entry.name === targetId) continue;

    let realEntryDir: string;
    try {
      realEntryDir = fs.realpathSync(entryPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(realPluginsRoot, realEntryDir)) continue;

    const manifestPath = path.join(realEntryDir, "plugin.json");
    let manifestStat: fs.Stats;
    try {
      manifestStat = fs.lstatSync(manifestPath);
    } catch {
      continue;
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) continue;
    const read = readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
    if (!read.ok) continue;
    try {
      const parsed = parseJsonStripBom<Record<string, unknown>>(read.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.id === targetId) {
        conflictingDirName = sanitizeDirName(entry.name, SERVER_PLUGIN_TEXT_SANITIZER);
      }
    } catch {
      /* ignore malformed sibling manifest */
    }
  }

  return { regularDirCount, conflictingDirName };
}

function writeManifestAtomically(targetDir: string, serialized: string): void {
  const tmpName = `.plugin.json.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(targetDir, tmpName);
  const finalPath = path.join(targetDir, "plugin.json");
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, finalPath);
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw new PluginStoreError(500, "manifest_write_error", "Unable to persist plugin manifest");
  }
}

export function installLocalPlugin(
  input: InstallPluginInput,
  options: PluginStoreOptions = {},
): PluginInstallResponse {
  const hasCatalogId = input.catalogId !== undefined;
  const hasManifest = input.manifest !== undefined;
  if (hasCatalogId === hasManifest) {
    throw new PluginStoreError(
      400,
      "invalid_request",
      'Provide exactly one of "catalogId" or "manifest"',
    );
  }
  if (input.overwrite !== undefined && typeof input.overwrite !== "boolean") {
    throw new PluginStoreError(400, "invalid_request", '"overwrite" must be a boolean');
  }
  const overwrite = input.overwrite === true;

  let sourceManifest: unknown;
  if (hasCatalogId) {
    if (typeof input.catalogId !== "string" || !input.catalogId.trim()) {
      throw new PluginStoreError(400, "invalid_request", '"catalogId" must be a non-empty string');
    }
    const found = findStarterCatalogManifest(input.catalogId.trim());
    if (!found) {
      const safeId = sanitizeDirName(input.catalogId.trim(), SERVER_PLUGIN_TEXT_SANITIZER);
      throw new PluginStoreError(
        404,
        "catalog_not_found",
        `Starter catalog entry "${safeId}" was not found`,
      );
    }
    sourceManifest = found;
  } else {
    sourceManifest = input.manifest;
  }

  const validation = validatePluginPayload(sourceManifest);
  if (!validation.valid || !validation.plugin) {
    throw new PluginStoreError(400, "invalid_manifest", "Plugin manifest failed validation", {
      errors: validation.errors,
    });
  }
  const validated = validation.plugin;
  if (!isValidPluginId(validated.id) || hasUnsafeDirName(validated.id)) {
    throw new PluginStoreError(400, "invalid_id", "Plugin id is not safe for installation");
  }

  const canonical = buildCanonicalManifest(validated);
  const serialized = `${JSON.stringify(canonical, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_MANIFEST_BYTES) {
    throw new PluginStoreError(
      400,
      "invalid_manifest",
      `Serialized plugin manifest exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
      {
        errors: [
          {
            path: "$",
            code: "manifest_too_large",
            message: `Manifest exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
          },
        ],
      },
    );
  }

  const realPluginsRoot = ensureSafePluginsRoot(resolvePluginsRootPath(options));
  const { regularDirCount, conflictingDirName } = inspectExistingPluginsRoot(
    realPluginsRoot,
    validated.id,
  );
  if (conflictingDirName !== null) {
    throw new PluginStoreError(
      409,
      "plugin_already_exists",
      `Plugin "${validated.id}" is already declared in directory "${conflictingDirName}"`,
      { id: validated.id },
    );
  }

  const targetDir = path.join(realPluginsRoot, validated.id);
  let targetLstat: fs.Stats | null = null;
  try {
    targetLstat = fs.lstatSync(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new PluginStoreError(400, "symlink_escape", "Unable to inspect target plugin directory");
    }
  }

  let overwritten = false;
  let createdDir = false;
  let realTargetDir: string;

  if (targetLstat) {
    if (targetLstat.isSymbolicLink() || !targetLstat.isDirectory()) {
      throw new PluginStoreError(
        400,
        "symlink_escape",
        "Target plugin path is a symbolic link or non-directory",
      );
    }
    try {
      realTargetDir = fs.realpathSync(targetDir);
    } catch {
      throw new PluginStoreError(400, "symlink_escape", "Target plugin directory could not be resolved safely");
    }
    if (!isInsideRoot(realPluginsRoot, realTargetDir)) {
      throw new PluginStoreError(
        400,
        "symlink_escape",
        "Target plugin directory escapes the controlled plugins root",
      );
    }
    if (!overwrite) {
      throw new PluginStoreError(
        409,
        "plugin_already_exists",
        `Plugin "${validated.id}" is already installed`,
        { id: validated.id },
      );
    }

    const existingManifestPath = path.join(realTargetDir, "plugin.json");
    try {
      const manifestStat = fs.lstatSync(existingManifestPath);
      if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
        throw new PluginStoreError(
          400,
          "symlink_escape",
          "Existing plugin.json is a symbolic link or non-regular file",
        );
      }
      const realManifest = fs.realpathSync(existingManifestPath);
      if (!isInsideRoot(realTargetDir, realManifest)) {
        throw new PluginStoreError(
          400,
          "symlink_escape",
          "Existing plugin.json escapes the controlled plugin directory",
        );
      }
    } catch (error) {
      if (error instanceof PluginStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new PluginStoreError(400, "symlink_escape", "Unable to inspect existing plugin.json");
      }
    }
    overwritten = true;
  } else {
    if (regularDirCount >= MAX_PLUGIN_DIRS) {
      throw new PluginStoreError(
        409,
        "directory_limit_exceeded",
        `Installed plugin directory limit (${MAX_PLUGIN_DIRS}) reached`,
      );
    }
    try {
      fs.mkdirSync(targetDir, { mode: 0o700 });
      createdDir = true;
      const createdStat = fs.lstatSync(targetDir);
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new PluginStoreError(400, "symlink_escape", "Created plugin directory is invalid");
      }
      realTargetDir = fs.realpathSync(targetDir);
      if (!isInsideRoot(realPluginsRoot, realTargetDir)) {
        throw new PluginStoreError(
          400,
          "symlink_escape",
          "Target plugin directory escapes the controlled plugins root",
        );
      }
    } catch (error) {
      if (error instanceof PluginStoreError) throw error;
      throw new PluginStoreError(500, "manifest_write_error", "Unable to create plugin directory");
    }
  }

  try {
    writeManifestAtomically(realTargetDir, serialized);
  } catch (error) {
    if (createdDir) {
      try {
        fs.rmdirSync(realTargetDir);
      } catch {
        /* ignore cleanup failure */
      }
    }
    throw error;
  }

  return {
    plugin: { ...validated, dirName: validated.id },
    overwritten,
  };
}

function collectSafeDeletionPlan(
  rootDir: string,
  currentDir: string,
  files: string[],
  dirs: string[],
  depth = 0,
): void {
  if (depth > 8) {
    throw new PluginStoreError(400, "symlink_escape", "Plugin directory nesting exceeds safety limit");
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    throw new PluginStoreError(400, "symlink_escape", "Unable to inspect plugin directory contents");
  }
  for (const entry of entries) {
    if (hasUnsafeDirName(entry.name)) {
      throw new PluginStoreError(400, "symlink_escape", "Plugin directory contains unsafe entry name");
    }
    const entryPath = path.join(currentDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      throw new PluginStoreError(400, "symlink_escape", "Unable to inspect plugin directory entry");
    }
    if (stat.isSymbolicLink()) {
      throw new PluginStoreError(
        400,
        "symlink_escape",
        "Plugin directory contains a symbolic link and cannot be removed safely",
      );
    }
    let realEntry: string;
    try {
      realEntry = fs.realpathSync(entryPath);
    } catch {
      throw new PluginStoreError(400, "symlink_escape", "Plugin entry could not be resolved safely");
    }
    if (!isInsideRoot(rootDir, realEntry)) {
      throw new PluginStoreError(400, "symlink_escape", "Plugin entry escapes the controlled directory");
    }
    if (stat.isDirectory()) {
      collectSafeDeletionPlan(rootDir, realEntry, files, dirs, depth + 1);
      dirs.push(realEntry);
    } else if (stat.isFile()) {
      files.push(realEntry);
    } else {
      throw new PluginStoreError(400, "symlink_escape", "Plugin directory contains a non-regular entry");
    }
  }
}

export function deleteLocalPlugin(
  id: string,
  options: PluginStoreOptions = {},
): PluginDeleteResponse {
  if (!isValidPluginId(id) || hasUnsafeDirName(id)) {
    throw new PluginStoreError(400, "invalid_id", "Invalid or reserved plugin id");
  }

  const pluginsRoot = resolvePluginsRootPath(options);
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(pluginsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PluginStoreError(404, "plugin_not_found", `Plugin "${id}" was not found`, { id });
    }
    throw new PluginStoreError(400, "plugins_root_invalid", "Unable to inspect plugins directory");
  }

  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new PluginStoreError(400, "plugins_root_invalid", "Plugins root must be a regular directory");
  }

  let realPluginsRoot: string;
  try {
    realPluginsRoot = fs.realpathSync(pluginsRoot);
  } catch {
    throw new PluginStoreError(400, "plugins_root_invalid", "Unable to resolve plugins root directory");
  }

  const targetDir = path.join(realPluginsRoot, id);
  let targetLstat: fs.Stats;
  try {
    targetLstat = fs.lstatSync(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PluginStoreError(404, "plugin_not_found", `Plugin "${id}" was not found`, { id });
    }
    throw new PluginStoreError(400, "symlink_escape", "Unable to inspect target plugin directory");
  }

  if (targetLstat.isSymbolicLink() || !targetLstat.isDirectory()) {
    throw new PluginStoreError(
      400,
      "symlink_escape",
      "Target plugin path is a symbolic link or non-directory",
    );
  }

  let realTargetDir: string;
  try {
    realTargetDir = fs.realpathSync(targetDir);
  } catch {
    throw new PluginStoreError(400, "symlink_escape", "Target plugin directory could not be resolved safely");
  }
  if (!isInsideRoot(realPluginsRoot, realTargetDir)) {
    throw new PluginStoreError(
      400,
      "symlink_escape",
      "Target plugin directory escapes the controlled plugins root",
    );
  }

  const files: string[] = [];
  const dirs: string[] = [];
  collectSafeDeletionPlan(realTargetDir, realTargetDir, files, dirs);

  try {
    for (const file of files) fs.unlinkSync(file);
    for (const dir of dirs) fs.rmdirSync(dir);
    fs.rmdirSync(realTargetDir);
  } catch {
    throw new PluginStoreError(500, "manifest_delete_error", "Unable to remove plugin directory");
  }

  return { deleted: true, id };
}
