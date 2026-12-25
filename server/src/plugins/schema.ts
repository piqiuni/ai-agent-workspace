import type {
  PluginCapability,
  PluginDiagnosticCode,
  PluginEntrySlot,
  PluginLinkItem,
  PluginManifestSummary,
  PluginPromptTemplate,
  PluginQuickAction,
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
import {
  PLUGIN_PROJECT_CAPABILITIES,
  PLUGIN_SCHEMA_V3,
  PLUGIN_V3_ONLY_TOP_KEYS,
  validateProjectPluginManifest,
} from "./projectExtensions.ts";

/**
 * ADR 0025, ADR 0027, and ADR 0031: Declarative plugin schema validator.
 *
 * Pure, zero-runtime-import, fail-closed validation shared directly by Gateway
 * modules and `scripts/validate-plugin.mjs` (runs without a prior build step).
 */

export const PLUGIN_SCHEMA_V1 = "sovrel-plugin-v1" as const;
export const PLUGIN_SCHEMA_V2 = "sovrel-plugin-v2" as const;
export { PLUGIN_SCHEMA_V3 };
export const PLUGIN_SCHEMA_VERSION = PLUGIN_SCHEMA_V3;
export const SUPPORTED_PLUGIN_SCHEMAS = [
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
] as const;

export const MAX_PLUGIN_DIRS = 64;
export const MAX_MANIFEST_BYTES = 16 * 1024;
export const MAX_PROMPT_TEMPLATES = 16;
export const MAX_WORKFLOW_PRESETS = 8;
export const MAX_SUGGESTED_CHECKS = 6;
export const MAX_STATUS_WIDGETS = 4;
export const MAX_LINKS_GROUP = 8;

export const PLUGIN_ENTRY_SLOTS = ["extensions", "collab"] as const;
export const PLUGIN_CAPABILITIES_V1 = ["readonly-panel", "external-link", "quick-action"] as const;
export const PLUGIN_CAPABILITIES_V2_ONLY = [
  "prompt-templates",
  "workflow-presets",
  "status-widgets",
  "links-group",
] as const;
export const PLUGIN_CAPABILITIES_V3_ONLY = PLUGIN_PROJECT_CAPABILITIES;
export const PLUGIN_CAPABILITIES = [
  ...PLUGIN_CAPABILITIES_V1,
  ...PLUGIN_CAPABILITIES_V2_ONLY,
  ...PLUGIN_CAPABILITIES_V3_ONLY,
] as const;
export const PLUGIN_QUICK_ACTIONS = [
  "open-sessions", "open-orchestrate", "open-nodes", "open-collab",
  "open-workers", "open-inbox", "open-settings", "open-meetings",
] as const;
export const PLUGIN_TARGET_PROVIDERS = ["any", "codex", "claude", "agy"] as const;
export const PLUGIN_STATUS_WIDGET_SOURCES = [
  "host-health", "swarm-summary", "pending-approvals", "recent-delegations", "usage-summary",
] as const;

export const RESERVED_PLUGIN_IDS = new Set<string>([
  "sessions",
  "workspaces",
  "plan",
  "orchestrate",
  "nodes",
  "extensions",
  "usage",
  "schedules",
]);

/** First-party optional plugins that ship disabled by default until opted in. */
export const DEFAULT_DISABLED_PLUGIN_IDS = new Set<string>(["meetings"]);

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,47}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const ALLOWED_V1_TOP_KEYS = new Set<string>([
  "schemaVersion", "id", "version", "displayName", "description", "entrySlot", "capabilities",
  "panelSummary", "externalUrl", "externalLabel", "quickAction", "quickActionLabel",
]);
const V2_ONLY_TOP_KEYS = new Set<string>(["promptTemplates", "workflowPresets", "statusWidgets", "links"]);
const ALLOWED_V2_TOP_KEYS = new Set<string>([...ALLOWED_V1_TOP_KEYS, ...V2_ONLY_TOP_KEYS]);

const ALLOWED_PROMPT_KEYS = new Set<string>(["id", "title", "description", "category", "prompt", "targetProvider"]);
const ALLOWED_WORKFLOW_KEYS = new Set<string>(["id", "title", "description", "role", "instructions", "suggestedChecks"]);
const ALLOWED_WIDGET_KEYS = new Set<string>(["id", "title", "source", "subtitle"]);
const ALLOWED_LINK_KEYS = new Set<string>(["label", "url", "description"]);

const ENTRY_SLOT_SET = new Set<string>(PLUGIN_ENTRY_SLOTS);
const CAP_V1_SET = new Set<string>(PLUGIN_CAPABILITIES_V1);
const CAP_V2_ONLY_SET = new Set<string>(PLUGIN_CAPABILITIES_V2_ONLY);
const CAP_V3_ONLY_SET = new Set<string>(PLUGIN_CAPABILITIES_V3_ONLY);
const QUICK_ACTION_SET = new Set<string>(PLUGIN_QUICK_ACTIONS);
const TARGET_PROVIDER_SET = new Set<string>(PLUGIN_TARGET_PROVIDERS);
const WIDGET_SOURCE_SET = new Set<string>(PLUGIN_STATUS_WIDGET_SOURCES);

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN_RE =
  /\b(?:github_pat_[A-Za-z0-9_]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const KV_SECRET_RE =
  /\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*([=:])\s*(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s,;'"`)\]}]{4,512})/gi;
const FILE_URI_RE = /file:\/\/\/[^\s"'`<>|)\]},;]+/gi;
const WINDOWS_ABS_PATH_RE =
  /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'`<>|)\]},;：，。！？、]+/g;
const WINDOWS_UNC_PATH_RE =
  /(?<![A-Za-z0-9_])\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+(?:\\[^\s"'`<>|)\]},;：，。！？、]+)*/g;
const POSIX_ABS_PATH_RE =
  /(?<![A-Za-z0-9:._-])\/(?:root|home|Users|var|etc|tmp|opt|srv|mnt|private|usr|proc|sys)\/[^\s"'`<>|)\]},;：，。！？、]*/g;
const SQLITE_PATH_RE =
  /(?<![A-Za-z0-9:._-])\/[^\s"'`<>|)\]},;]*\.(?:db|sqlite|sqlite3)(?:\b|(?![A-Za-z0-9_-]))/gi;

function defaultRedactText(value: string): string {
  if (!value) return "";
  let text = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) text += value[i];
  }
  return text
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED]")
    .replace(BEARER_TOKEN_RE, "[REDACTED]")
    .replace(KNOWN_TOKEN_RE, "[REDACTED]")
    .replace(KV_SECRET_RE, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`)
    .replace(FILE_URI_RE, "[path-redacted]")
    .replace(WINDOWS_UNC_PATH_RE, "[path-redacted]")
    .replace(WINDOWS_ABS_PATH_RE, "[path-redacted]")
    .replace(POSIX_ABS_PATH_RE, "[path-redacted]")
    .replace(SQLITE_PATH_RE, "[path-redacted]");
}

function defaultClipText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  if (maxChars <= 1) return { text: value.slice(0, Math.max(0, maxChars)), truncated: true };
  return { text: `${value.slice(0, maxChars - 1)}…`, truncated: true };
}

export const DEFAULT_PLUGIN_TEXT_SANITIZER: PluginTextSanitizer = {
  redact: defaultRedactText,
  clip: defaultClipText,
};

function addIssue(
  issues: PluginValidationIssue[],
  path: string,
  code: PluginDiagnosticCode,
  message: string,
): void {
  issues.push({ path, code, message });
}

export function sanitizeDirName(
  raw: string,
  sanitizer: PluginTextSanitizer = DEFAULT_PLUGIN_TEXT_SANITIZER,
): string {
  const safe = raw.replace(/[\u0000-\u001f\u007f-\u009f\\/]/g, "_").trim();
  return sanitizer.clip(safe || "<unknown>", 64).text;
}

function safeKeyLabel(raw: string, sanitizer: PluginTextSanitizer): string {
  return sanitizer.clip(sanitizeDirName(raw, sanitizer), 40).text;
}

function sanitizeText(value: string, maxChars: number, sanitizer: PluginTextSanitizer): string {
  return sanitizer.clip(sanitizer.redact(value).trim(), maxChars).text;
}

export function isValidPluginId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID_RE.test(value) && !RESERVED_PLUGIN_IDS.has(value);
}

export function validateSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    return null;
  }
  return parsed.toString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseRequiredText(
  value: unknown,
  maxChars: number,
  sanitizer: PluginTextSanitizer,
): string | null {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) return null;
  return sanitizeText(trimmed, maxChars, sanitizer);
}

function parseOptionalText(
  value: unknown,
  maxChars: number,
  sanitizer: PluginTextSanitizer,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length > maxChars) return { ok: false };
  return { ok: true, value: trimmed ? sanitizeText(trimmed, maxChars, sanitizer) : null };
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      const safeKey = safeKeyLabel(key, sanitizer);
      addIssue(issues, `${prefix}.${safeKey}`, "unknown_field", `Unknown field "${safeKey}" is not allowed`);
    }
  }
}

function parseUniqueItemId(
  rawId: unknown,
  itemPath: string,
  label: string,
  code: PluginDiagnosticCode,
  seen: Set<string>,
  issues: PluginValidationIssue[],
): string | null {
  if (typeof rawId !== "string" || !PLUGIN_ID_RE.test(rawId)) {
    addIssue(issues, `${itemPath}.id`, code, `${label} id must match ^[a-z0-9][a-z0-9-_]{1,47}$`);
    return null;
  }
  if (seen.has(rawId)) {
    addIssue(issues, `${itemPath}.id`, code, `Duplicate ${label.toLowerCase()} id "${rawId}"`);
    return null;
  }
  seen.add(rawId);
  return rawId;
}

function prepareContributionArray(
  raw: unknown,
  hasCap: boolean,
  field: string,
  capability: string,
  maxItems: number,
  code: PluginDiagnosticCode,
  issues: PluginValidationIssue[],
): unknown[] | null {
  if (raw !== undefined && !hasCap) {
    addIssue(issues, field, code, `${field} requires the "${capability}" capability`);
    return null;
  }
  if (!hasCap) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxItems) {
    addIssue(issues, field, code, `${field} must be an array with 1..${maxItems} items`);
    return null;
  }
  return raw;
}

function validatePromptTemplates(
  raw: unknown,
  hasCap: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginPromptTemplate[] {
  const code: PluginDiagnosticCode = "invalid_prompt_templates";
  const items = prepareContributionArray(
    raw,
    hasCap,
    "promptTemplates",
    "prompt-templates",
    MAX_PROMPT_TEMPLATES,
    code,
    issues,
  );
  if (!items) return [];
  const out: PluginPromptTemplate[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const p = `promptTemplates[${i}]`;
    const entry = items[i];
    if (!isPlainRecord(entry)) {
      addIssue(issues, p, code, "Prompt template entry must be an object");
      continue;
    }
    checkUnknownKeys(entry, ALLOWED_PROMPT_KEYS, p, sanitizer, issues);
    const id = parseUniqueItemId(entry.id, p, "Prompt template", code, seen, issues);
    const title = parseRequiredText(entry.title, 80, sanitizer);
    if (!title) addIssue(issues, `${p}.title`, code, "Prompt template title must be a non-empty string (<= 80 chars)");
    const desc = parseOptionalText(entry.description, 240, sanitizer);
    if (!desc.ok) addIssue(issues, `${p}.description`, code, "Prompt template description must be a string (<= 240 chars)");
    const category = parseOptionalText(entry.category, 32, sanitizer);
    if (!category.ok) addIssue(issues, `${p}.category`, code, "Prompt template category must be a string (<= 32 chars)");
    const prompt = parseRequiredText(entry.prompt, 4000, sanitizer);
    if (!prompt) addIssue(issues, `${p}.prompt`, code, "Prompt template prompt must be a non-empty string (<= 4000 chars)");
    let targetProvider: PluginTargetProvider = "any";
    if (entry.targetProvider !== undefined && entry.targetProvider !== null) {
      if (typeof entry.targetProvider !== "string" || !TARGET_PROVIDER_SET.has(entry.targetProvider)) {
        addIssue(issues, `${p}.targetProvider`, code, 'targetProvider must be one of "any", "codex", "claude", "agy"');
      } else {
        targetProvider = entry.targetProvider as PluginTargetProvider;
      }
    }
    if (id && title && prompt && desc.ok && category.ok) {
      out.push({ id, title, description: desc.value, category: category.value, prompt, targetProvider });
    }
  }
  return out;
}

function validateWorkflowPresets(
  raw: unknown,
  hasCap: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginWorkflowPreset[] {
  const code: PluginDiagnosticCode = "invalid_workflow_presets";
  const items = prepareContributionArray(
    raw,
    hasCap,
    "workflowPresets",
    "workflow-presets",
    MAX_WORKFLOW_PRESETS,
    code,
    issues,
  );
  if (!items) return [];
  const out: PluginWorkflowPreset[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const p = `workflowPresets[${i}]`;
    const entry = items[i];
    if (!isPlainRecord(entry)) {
      addIssue(issues, p, code, "Workflow preset entry must be an object");
      continue;
    }
    checkUnknownKeys(entry, ALLOWED_WORKFLOW_KEYS, p, sanitizer, issues);
    const id = parseUniqueItemId(entry.id, p, "Workflow preset", code, seen, issues);
    const title = parseRequiredText(entry.title, 80, sanitizer);
    if (!title) addIssue(issues, `${p}.title`, code, "Workflow preset title must be a non-empty string (<= 80 chars)");
    const desc = parseOptionalText(entry.description, 240, sanitizer);
    if (!desc.ok) addIssue(issues, `${p}.description`, code, "Workflow preset description must be a string (<= 240 chars)");
    const role = parseRequiredText(entry.role, 64, sanitizer);
    if (!role) addIssue(issues, `${p}.role`, code, "Workflow preset role must be a non-empty string (<= 64 chars)");
    const instructions = parseRequiredText(entry.instructions, 4000, sanitizer);
    if (!instructions) addIssue(issues, `${p}.instructions`, code, "Workflow preset instructions must be a non-empty string (<= 4000 chars)");
    const suggestedChecks: string[] = [];
    if (entry.suggestedChecks !== undefined && entry.suggestedChecks !== null) {
      if (!Array.isArray(entry.suggestedChecks) || entry.suggestedChecks.length > MAX_SUGGESTED_CHECKS) {
        addIssue(issues, `${p}.suggestedChecks`, code, `suggestedChecks must be an array of at most ${MAX_SUGGESTED_CHECKS} items`);
      } else {
        for (let j = 0; j < entry.suggestedChecks.length; j += 1) {
          const check = parseRequiredText(entry.suggestedChecks[j], 160, sanitizer);
          if (!check) {
            addIssue(issues, `${p}.suggestedChecks[${j}]`, code, "Each suggestedCheck must be a non-empty string (<= 160 chars)");
          } else {
            suggestedChecks.push(check);
          }
        }
      }
    }
    if (id && title && role && instructions && desc.ok) {
      out.push({ id, title, description: desc.value, role, instructions, suggestedChecks });
    }
  }
  return out;
}

function validateStatusWidgets(
  raw: unknown,
  hasCap: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginStatusWidget[] {
  const code: PluginDiagnosticCode = "invalid_status_widgets";
  const items = prepareContributionArray(
    raw,
    hasCap,
    "statusWidgets",
    "status-widgets",
    MAX_STATUS_WIDGETS,
    code,
    issues,
  );
  if (!items) return [];
  const out: PluginStatusWidget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const p = `statusWidgets[${i}]`;
    const entry = items[i];
    if (!isPlainRecord(entry)) {
      addIssue(issues, p, code, "Status widget entry must be an object");
      continue;
    }
    checkUnknownKeys(entry, ALLOWED_WIDGET_KEYS, p, sanitizer, issues);
    const id = parseUniqueItemId(entry.id, p, "Status widget", code, seen, issues);
    const title = parseRequiredText(entry.title, 80, sanitizer);
    if (!title) addIssue(issues, `${p}.title`, code, "Status widget title must be a non-empty string (<= 80 chars)");
    const source =
      typeof entry.source === "string" && WIDGET_SOURCE_SET.has(entry.source)
        ? (entry.source as PluginStatusWidgetSource)
        : null;
    if (!source) {
      addIssue(issues, `${p}.source`, code, 'Status widget source must be "host-health", "swarm-summary", "pending-approvals", "recent-delegations", or "usage-summary"');
    }
    const subtitle = parseOptionalText(entry.subtitle, 160, sanitizer);
    if (!subtitle.ok) addIssue(issues, `${p}.subtitle`, code, "Status widget subtitle must be a string (<= 160 chars)");
    if (id && title && source && subtitle.ok) {
      out.push({ id, title, source, subtitle: subtitle.value });
    }
  }
  return out;
}

function validateLinksGroup(
  raw: unknown,
  hasCap: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginLinkItem[] {
  const code: PluginDiagnosticCode = "invalid_links_group";
  const items = prepareContributionArray(
    raw,
    hasCap,
    "links",
    "links-group",
    MAX_LINKS_GROUP,
    code,
    issues,
  );
  if (!items) return [];
  const out: PluginLinkItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const p = `links[${i}]`;
    const entry = items[i];
    if (!isPlainRecord(entry)) {
      addIssue(issues, p, code, "Link entry must be an object");
      continue;
    }
    checkUnknownKeys(entry, ALLOWED_LINK_KEYS, p, sanitizer, issues);
    const label = parseRequiredText(entry.label, 64, sanitizer);
    if (!label) addIssue(issues, `${p}.label`, code, "Link label must be a non-empty string (<= 64 chars)");
    const url = validateSafeHttpsUrl(entry.url);
    if (!url) addIssue(issues, `${p}.url`, code, "Link url must be a valid https:// URL without embedded credentials");
    const desc = parseOptionalText(entry.description, 160, sanitizer);
    if (!desc.ok) addIssue(issues, `${p}.description`, code, "Link description must be a string (<= 160 chars)");
    if (label && url && desc.ok) out.push({ label, url, description: desc.value });
  }
  return out;
}

export function validatePluginManifest(
  raw: unknown,
  options: ValidatePluginManifestOptions = {},
): PluginValidateResponse {
  const sanitizer = options.sanitizer ?? DEFAULT_PLUGIN_TEXT_SANITIZER;
  if (!isPlainRecord(raw)) {
    return {
      valid: false,
      errors: [{ path: "$", code: "invalid_json", message: "Manifest must be a JSON object" }],
    };
  }

  const issues: PluginValidationIssue[] = [];
  const schemaVersion: PluginSchemaVersion | null =
    raw.schemaVersion === PLUGIN_SCHEMA_V1 ||
    raw.schemaVersion === PLUGIN_SCHEMA_V2 ||
    raw.schemaVersion === PLUGIN_SCHEMA_V3
      ? raw.schemaVersion
      : null;
  if (!schemaVersion) {
    addIssue(
      issues,
      "schemaVersion",
      "invalid_schema_version",
      `schemaVersion must be "${PLUGIN_SCHEMA_V1}", "${PLUGIN_SCHEMA_V2}", or "${PLUGIN_SCHEMA_V3}"`,
    );
  }

  if (schemaVersion === PLUGIN_SCHEMA_V3) {
    return validateProjectPluginManifest(raw, options, {
      sanitizer,
      knownCapabilities: new Set<string>(PLUGIN_CAPABILITIES),
      validateBase: (baseRaw) => validatePluginManifest(baseRaw, options),
    });
  }

  const isV1 = schemaVersion === PLUGIN_SCHEMA_V1;
  for (const key of Object.keys(raw)) {
    if ((PLUGIN_V3_ONLY_TOP_KEYS as readonly string[]).includes(key)) {
      if (raw[key] !== undefined) {
        addIssue(
          issues,
          key,
          "v3_feature_requires_v3_schema",
          `Field "${key}" requires schemaVersion "${PLUGIN_SCHEMA_V3}"`,
        );
      }
      continue;
    }
    if (isV1 && V2_ONLY_TOP_KEYS.has(key)) {
      if (raw[key] !== undefined) {
        addIssue(issues, key, "v2_feature_requires_v2_schema", `Field "${key}" requires schemaVersion "${PLUGIN_SCHEMA_V2}"`);
      }
      continue;
    }
    if (!ALLOWED_V2_TOP_KEYS.has(key)) {
      const safeKey = safeKeyLabel(key, sanitizer);
      addIssue(issues, safeKey, "unknown_field", `Unknown top-level field "${safeKey}" is not allowed`);
    }
  }

  const id = typeof raw.id === "string" && PLUGIN_ID_RE.test(raw.id) ? raw.id : null;
  if (!id) {
    addIssue(issues, "id", "invalid_id", "id must match ^[a-z0-9][a-z0-9-_]{1,47}$");
  } else if (RESERVED_PLUGIN_IDS.has(id)) {
    addIssue(issues, "id", "reserved_id", `id "${id}" conflicts with a built-in activity domain`);
  }

  const version =
    typeof raw.version === "string" && raw.version.length > 0 && raw.version.length <= 32 && SEMVER_RE.test(raw.version)
      ? raw.version
      : null;
  if (!version) addIssue(issues, "version", "invalid_version", "version must be a valid semver string (<= 32 chars)");

  const displayName = parseRequiredText(raw.displayName, 64, sanitizer);
  if (!displayName) addIssue(issues, "displayName", "invalid_display_name", "displayName must be a non-empty string (<= 64 chars)");

  let description: string | null = null;
  if (typeof raw.description !== "string" || CONTROL_CHAR_RE.test(raw.description) || raw.description.trim().length > 240) {
    addIssue(issues, "description", "invalid_description", "description must be a string (<= 240 chars)");
  } else {
    description = sanitizeText(raw.description, 240, sanitizer);
  }

  const entrySlot =
    typeof raw.entrySlot === "string" && ENTRY_SLOT_SET.has(raw.entrySlot)
      ? (raw.entrySlot as PluginEntrySlot)
      : null;
  if (!entrySlot) addIssue(issues, "entrySlot", "invalid_entry_slot", 'entrySlot must be "extensions" or "collab"');

  const capabilities: PluginCapability[] = [];
  const seenCaps = new Set<string>();
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) {
    addIssue(issues, "capabilities", "invalid_capabilities", "capabilities must be a non-empty array");
  } else {
    for (let i = 0; i < raw.capabilities.length; i += 1) {
      const item = raw.capabilities[i];
      if (typeof item !== "string") {
        addIssue(issues, `capabilities[${i}]`, "invalid_capabilities", "capabilities must contain only strings");
        continue;
      }
      if (CAP_V3_ONLY_SET.has(item)) {
        addIssue(
          issues,
          `capabilities[${i}]`,
          "v3_feature_requires_v3_schema",
          `Capability "${item}" requires schemaVersion "${PLUGIN_SCHEMA_V3}"`,
        );
        continue;
      }
      if (CAP_V2_ONLY_SET.has(item)) {
        if (isV1) {
          addIssue(issues, `capabilities[${i}]`, "v2_feature_requires_v2_schema", `Capability "${item}" requires schemaVersion "${PLUGIN_SCHEMA_V2}"`);
          continue;
        }
      } else if (!CAP_V1_SET.has(item)) {
        addIssue(issues, `capabilities[${i}]`, "unknown_capability", `Unknown capability "${safeKeyLabel(item, sanitizer)}"`);
        continue;
      }
      if (seenCaps.has(item)) {
        addIssue(issues, `capabilities[${i}]`, "invalid_capabilities", "capabilities must not contain duplicates");
        continue;
      }
      seenCaps.add(item);
      capabilities.push(item as PluginCapability);
    }
  }

  let externalUrl: string | null = null;
  if (raw.externalUrl !== undefined && raw.externalUrl !== null) {
    if (!seenCaps.has("external-link")) {
      addIssue(issues, "externalUrl", "invalid_external_url", 'externalUrl requires the "external-link" capability');
    } else {
      externalUrl = validateSafeHttpsUrl(raw.externalUrl);
      if (!externalUrl) {
        addIssue(issues, "externalUrl", "invalid_external_url", "externalUrl must be a valid https:// URL without embedded credentials");
      }
    }
  }

  const externalLabel = parseOptionalText(raw.externalLabel, 64, sanitizer);
  if (!externalLabel.ok || (externalLabel.value && !seenCaps.has("external-link"))) {
    addIssue(issues, "externalLabel", "invalid_optional_field", 'externalLabel must be a string (<= 64 chars) with "external-link" capability');
  }

  let quickAction: PluginQuickAction | null = null;
  if (raw.quickAction !== undefined && raw.quickAction !== null) {
    if (!seenCaps.has("quick-action")) {
      addIssue(issues, "quickAction", "invalid_quick_action", 'quickAction requires the "quick-action" capability');
    } else if (typeof raw.quickAction !== "string" || !QUICK_ACTION_SET.has(raw.quickAction)) {
      addIssue(issues, "quickAction", "invalid_quick_action", "quickAction must be a whitelisted built-in navigation action");
    } else {
      quickAction = raw.quickAction as PluginQuickAction;
    }
  }

  const quickActionLabel = parseOptionalText(raw.quickActionLabel, 64, sanitizer);
  if (!quickActionLabel.ok || (quickActionLabel.value && !seenCaps.has("quick-action"))) {
    addIssue(issues, "quickActionLabel", "invalid_optional_field", 'quickActionLabel must be a string (<= 64 chars) with "quick-action" capability');
  }

  const panelSummary = parseOptionalText(raw.panelSummary, 400, sanitizer);
  if (!panelSummary.ok || (panelSummary.value && !seenCaps.has("readonly-panel"))) {
    addIssue(issues, "panelSummary", "invalid_optional_field", 'panelSummary must be a string (<= 400 chars) with "readonly-panel" capability');
  }

  const promptTemplates = isV1
    ? []
    : validatePromptTemplates(raw.promptTemplates, seenCaps.has("prompt-templates"), sanitizer, issues);
  const workflowPresets = isV1
    ? []
    : validateWorkflowPresets(raw.workflowPresets, seenCaps.has("workflow-presets"), sanitizer, issues);
  const statusWidgets = isV1
    ? []
    : validateStatusWidgets(raw.statusWidgets, seenCaps.has("status-widgets"), sanitizer, issues);
  const links = isV1
    ? []
    : validateLinksGroup(raw.links, seenCaps.has("links-group"), sanitizer, issues);

  if (
    issues.length > 0 ||
    !schemaVersion ||
    !id ||
    !version ||
    !displayName ||
    description === null ||
    !entrySlot ||
    !externalLabel.ok ||
    !quickActionLabel.ok ||
    !panelSummary.ok
  ) {
    return { valid: false, errors: issues };
  }

  return {
    valid: true,
    plugin: {
      schemaVersion,
      id,
      namespace: id,
      version,
      displayName,
      description,
      entrySlot,
      capabilities,
      panelSummary: panelSummary.value,
      externalUrl,
      externalLabel: externalLabel.value,
      quickAction,
      quickActionLabel: quickActionLabel.value,
      promptTemplates,
      workflowPresets,
      statusWidgets,
      links,
      requires: null,
      permissions: [],
      projectPages: [],
      taskFields: [],
      artifactTypes: [],
      projectQuickActions: [],
      dirName: sanitizeDirName(options.dirName ?? id, sanitizer),
    },
    errors: [],
  };
}
