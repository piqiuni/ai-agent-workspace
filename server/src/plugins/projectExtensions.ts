import type {
  PluginArtifactLocatorKind,
  PluginArtifactType,
  PluginCapability,
  PluginManifestSummary,
  PluginProjectContributionKind,
  PluginProjectPage,
  PluginProjectPageSlot,
  PluginProjectPermission,
  PluginProjectQuickAction,
  PluginProjectQuickActionItem,
  PluginSchemaVersion,
  PluginTaskField,
  PluginTaskFieldValueType,
  PluginTextSanitizer,
  PluginValidateResponse,
  PluginValidationIssue,
  ValidatePluginManifestOptions,
} from "./types.js";
import {
  negotiateVersionRequirements,
  parseVersionRequirements,
} from "./pluginCompatibility.ts";

/**
 * ADR 0031: Declarative project extension contract.
 *
 * This module intentionally contains no dynamic imports, script execution,
 * remote fetch, secret-store access, or route registration. Project grants
 * authorize declarations; they do not weaken the Gateway or PM ownership
 * boundaries.
 */

export const PLUGIN_SCHEMA_V3 = "sovrel-plugin-v3" as const;
export {
  PLUGIN_CONTRACT_VERSIONS,
  PLUGIN_HOST_API_VERSION,
  negotiatePluginCompatibility,
  type PluginCompatibilityContext,
} from "./pluginCompatibility.ts";

export const PLUGIN_PROJECT_CAPABILITIES = [
  "project-pages",
  "task-fields",
  "artifact-types",
  "project-quick-actions",
] as const;

export const PLUGIN_PROJECT_PERMISSIONS = [
  "project.page.read",
  "project.task-field.declare",
  "project.artifact-type.declare",
  "project.quick-action.invoke",
] as const;

export const PLUGIN_PROJECT_PAGE_SLOTS = [
  "project-overview",
  "task-detail",
  "artifact-detail",
] as const;

export const PLUGIN_TASK_FIELD_TYPES = [
  "text",
  "number",
  "date",
  "boolean",
  "enum",
] as const;

export const PLUGIN_ARTIFACT_LOCATOR_KINDS = [
  "file",
  "url",
  "diff",
  "report",
  "note",
] as const;

export const PLUGIN_PROJECT_QUICK_ACTIONS = [
  "open-project-overview",
  "open-project-tasks",
  "open-project-roadmap",
  "open-project-okr",
  "open-project-artifacts",
  "open-project-settings",
] as const;

export const PLUGIN_V3_ONLY_TOP_KEYS = [
  "requires",
  "permissions",
  "projectPages",
  "taskFields",
  "artifactTypes",
  "projectQuickActions",
] as const;

export const MAX_PROJECT_PAGES = 8;
export const MAX_TASK_FIELDS = 16;
export const MAX_ARTIFACT_TYPES = 12;
export const MAX_PROJECT_QUICK_ACTIONS = 8;
export const MAX_TASK_FIELD_ENUM_OPTIONS = 16;
export const MAX_ARTIFACT_LOCATOR_KINDS = 5;

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,47}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const PROJECT_CAP_SET = new Set<string>(PLUGIN_PROJECT_CAPABILITIES);
const PERMISSION_SET = new Set<string>(PLUGIN_PROJECT_PERMISSIONS);
const PAGE_SLOT_SET = new Set<string>(PLUGIN_PROJECT_PAGE_SLOTS);
const TASK_FIELD_TYPE_SET = new Set<string>(PLUGIN_TASK_FIELD_TYPES);
const ARTIFACT_LOCATOR_SET = new Set<string>(PLUGIN_ARTIFACT_LOCATOR_KINDS);
const PROJECT_QUICK_ACTION_SET = new Set<string>(PLUGIN_PROJECT_QUICK_ACTIONS);
const PROJECT_PAGE_KEYS = new Set<string>(["id", "title", "description", "slot", "view"]);
const TASK_FIELD_KEYS = new Set<string>(["id", "label", "description", "valueType", "enumOptions"]);
const ARTIFACT_TYPE_KEYS = new Set<string>([
  "id",
  "title",
  "description",
  "acceptedLocatorKinds",
]);
const PROJECT_QUICK_ACTION_KEYS = new Set<string>(["id", "label", "action"]);

const CAPABILITY_CONTRACT: Readonly<
  Record<
    PluginProjectCapabilityField,
    {
      capability: PluginCapability;
      permission: PluginProjectPermission;
      kind: PluginProjectContributionKind;
    }
  >
> = {
  projectPages: {
    capability: "project-pages",
    permission: "project.page.read",
    kind: "project-page",
  },
  taskFields: {
    capability: "task-fields",
    permission: "project.task-field.declare",
    kind: "task-field",
  },
  artifactTypes: {
    capability: "artifact-types",
    permission: "project.artifact-type.declare",
    kind: "artifact-type",
  },
  projectQuickActions: {
    capability: "project-quick-actions",
    permission: "project.quick-action.invoke",
    kind: "project-quick-action",
  },
};

type PluginProjectCapabilityField =
  | "projectPages"
  | "taskFields"
  | "artifactTypes"
  | "projectQuickActions";

export interface ProjectManifestValidationDeps {
  sanitizer: PluginTextSanitizer;
  knownCapabilities: ReadonlySet<string>;
  validateBase: (raw: Record<string, unknown>) => PluginValidateResponse;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function addIssue(
  issues: PluginValidationIssue[],
  path: string,
  code: PluginValidationIssue["code"],
  message: string,
): void {
  issues.push({ path, code, message });
}

function safeLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "_").slice(0, 80);
}

function parseRequiredText(
  value: unknown,
  maxChars: number,
  sanitizer: PluginTextSanitizer,
): string | null {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  return sanitizer.clip(sanitizer.redact(trimmed), maxChars).text;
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
  return {
    ok: true,
    value: trimmed ? sanitizer.clip(sanitizer.redact(trimmed), maxChars).text : null,
  };
}

function parseUniqueId(
  value: unknown,
  path: string,
  code: PluginValidationIssue["code"],
  seen: Set<string>,
  issues: PluginValidationIssue[],
): string | null {
  if (typeof value !== "string" || !PLUGIN_ID_RE.test(value)) {
    addIssue(issues, path, code, "Contribution id must match ^[a-z0-9][a-z0-9-_]{1,47}$");
    return null;
  }
  if (seen.has(value)) {
    addIssue(issues, path, code, `Duplicate contribution id "${value}"`);
    return null;
  }
  seen.add(value);
  return value;
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: PluginValidationIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      addIssue(issues, `${prefix}.${safeLabel(key)}`, "unknown_field", `Unknown field "${safeLabel(key)}"`);
    }
  }
}

function prepareContributionArray(
  raw: unknown,
  hasCapability: boolean,
  field: PluginProjectCapabilityField,
  maxItems: number,
  code: PluginValidationIssue["code"],
  issues: PluginValidationIssue[],
): unknown[] | null {
  if (raw !== undefined && !hasCapability) {
    addIssue(issues, field, code, `${field} requires capability "${CAPABILITY_CONTRACT[field].capability}"`);
    return null;
  }
  if (!hasCapability) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxItems) {
    addIssue(issues, field, code, `${field} must be an array with 1..${maxItems} items`);
    return null;
  }
  return raw;
}

export function pluginContributionId(
  namespace: string,
  kind: PluginProjectContributionKind,
  id: string,
): string {
  return `plugin:${namespace}/${kind}/${id}`;
}

function validateProjectPages(
  raw: unknown,
  namespace: string,
  hasCapability: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginProjectPage[] {
  const items = prepareContributionArray(
    raw,
    hasCapability,
    "projectPages",
    MAX_PROJECT_PAGES,
    "invalid_project_pages",
    issues,
  );
  if (!items) return [];
  const out: PluginProjectPage[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const path = `projectPages[${i}]`;
    const item = items[i];
    if (!isPlainRecord(item)) {
      addIssue(issues, path, "invalid_project_pages", "Project page must be an object");
      continue;
    }
    checkUnknownKeys(item, PROJECT_PAGE_KEYS, path, issues);
    const id = parseUniqueId(item.id, `${path}.id`, "invalid_project_pages", seen, issues);
    const title = parseRequiredText(item.title, 80, sanitizer);
    if (!title) addIssue(issues, `${path}.title`, "invalid_project_pages", "Title must be non-empty (<= 80 chars)");
    const description = parseOptionalText(item.description, 240, sanitizer);
    if (!description.ok) addIssue(issues, `${path}.description`, "invalid_project_pages", "Description must be <= 240 chars");
    const slot =
      typeof item.slot === "string" && PAGE_SLOT_SET.has(item.slot)
        ? (item.slot as PluginProjectPageSlot)
        : null;
    if (!slot) addIssue(issues, `${path}.slot`, "invalid_project_pages", "slot is not whitelisted");
    let view: PluginProjectPage["view"];
    let viewValid = true;
    if (item.view !== undefined) {
      if (!isPlainRecord(item.view) || item.view.kind !== "project-context" ||
          typeof item.view.query !== "string" || !item.view.query.trim() ||
          item.view.query.length > 200 || CONTROL_CHAR_RE.test(item.view.query) ||
          Object.keys(item.view).some(key => key !== "kind" && key !== "query")) {
        addIssue(issues, `${path}.view`, "invalid_project_pages", "view must be a bounded project-context query");
        viewValid = false;
      } else {
        view = { kind: "project-context", query: sanitizer.clip(sanitizer.redact(item.view.query.trim()), 200).text };
      }
    }
    if (id && title && description.ok && slot && viewValid) {
      out.push({
        id,
        contributionId: pluginContributionId(namespace, "project-page", id),
        title,
        description: description.value,
        slot,
        ...(view ? { view } : {}),
      });
    }
  }
  return out;
}

function validateTaskFields(
  raw: unknown,
  namespace: string,
  hasCapability: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginTaskField[] {
  const items = prepareContributionArray(
    raw,
    hasCapability,
    "taskFields",
    MAX_TASK_FIELDS,
    "invalid_task_fields",
    issues,
  );
  if (!items) return [];
  const out: PluginTaskField[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const path = `taskFields[${i}]`;
    const item = items[i];
    if (!isPlainRecord(item)) {
      addIssue(issues, path, "invalid_task_fields", "Task field must be an object");
      continue;
    }
    checkUnknownKeys(item, TASK_FIELD_KEYS, path, issues);
    const id = parseUniqueId(item.id, `${path}.id`, "invalid_task_fields", seen, issues);
    const label = parseRequiredText(item.label, 80, sanitizer);
    if (!label) addIssue(issues, `${path}.label`, "invalid_task_fields", "Label must be non-empty (<= 80 chars)");
    const description = parseOptionalText(item.description, 240, sanitizer);
    if (!description.ok) addIssue(issues, `${path}.description`, "invalid_task_fields", "Description must be <= 240 chars");
    const valueType =
      typeof item.valueType === "string" && TASK_FIELD_TYPE_SET.has(item.valueType)
        ? (item.valueType as PluginTaskFieldValueType)
        : null;
    if (!valueType) addIssue(issues, `${path}.valueType`, "invalid_task_fields", "valueType is not whitelisted");

    const enumOptions: string[] = [];
    let enumOptionsOk = true;
    if (valueType === "enum") {
      if (
        !Array.isArray(item.enumOptions) ||
        item.enumOptions.length === 0 ||
        item.enumOptions.length > MAX_TASK_FIELD_ENUM_OPTIONS
      ) {
        enumOptionsOk = false;
        addIssue(
          issues,
          `${path}.enumOptions`,
          "invalid_task_fields",
          `enumOptions must contain 1..${MAX_TASK_FIELD_ENUM_OPTIONS} values`,
        );
      } else {
        const optionSet = new Set<string>();
        for (let j = 0; j < item.enumOptions.length; j += 1) {
          const option = parseRequiredText(item.enumOptions[j], 80, sanitizer);
          if (!option || optionSet.has(option)) {
            enumOptionsOk = false;
            addIssue(
              issues,
              `${path}.enumOptions[${j}]`,
              "invalid_task_fields",
              "Enum option must be unique and non-empty (<= 80 chars)",
            );
          } else {
            optionSet.add(option);
            enumOptions.push(option);
          }
        }
      }
    } else if (item.enumOptions !== undefined) {
      enumOptionsOk = false;
      addIssue(issues, `${path}.enumOptions`, "invalid_task_fields", "enumOptions is only allowed for valueType enum");
    }
    if (id && label && description.ok && valueType && enumOptionsOk) {
      out.push({
        id,
        contributionId: pluginContributionId(namespace, "task-field", id),
        label,
        description: description.value,
        valueType,
        enumOptions,
      });
    }
  }
  return out;
}

function validateArtifactTypes(
  raw: unknown,
  namespace: string,
  hasCapability: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginArtifactType[] {
  const items = prepareContributionArray(
    raw,
    hasCapability,
    "artifactTypes",
    MAX_ARTIFACT_TYPES,
    "invalid_artifact_types",
    issues,
  );
  if (!items) return [];
  const out: PluginArtifactType[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const path = `artifactTypes[${i}]`;
    const item = items[i];
    if (!isPlainRecord(item)) {
      addIssue(issues, path, "invalid_artifact_types", "Artifact type must be an object");
      continue;
    }
    checkUnknownKeys(item, ARTIFACT_TYPE_KEYS, path, issues);
    const id = parseUniqueId(item.id, `${path}.id`, "invalid_artifact_types", seen, issues);
    const title = parseRequiredText(item.title, 80, sanitizer);
    if (!title) addIssue(issues, `${path}.title`, "invalid_artifact_types", "Title must be non-empty (<= 80 chars)");
    const description = parseOptionalText(item.description, 240, sanitizer);
    if (!description.ok) addIssue(issues, `${path}.description`, "invalid_artifact_types", "Description must be <= 240 chars");

    const acceptedLocatorKinds: PluginArtifactLocatorKind[] = [];
    let locatorKindsOk = true;
    if (
      !Array.isArray(item.acceptedLocatorKinds) ||
      item.acceptedLocatorKinds.length === 0 ||
      item.acceptedLocatorKinds.length > MAX_ARTIFACT_LOCATOR_KINDS
    ) {
      locatorKindsOk = false;
      addIssue(
        issues,
        `${path}.acceptedLocatorKinds`,
        "invalid_artifact_types",
        `acceptedLocatorKinds must contain 1..${MAX_ARTIFACT_LOCATOR_KINDS} values`,
      );
    } else {
      const locatorSet = new Set<string>();
      for (let j = 0; j < item.acceptedLocatorKinds.length; j += 1) {
        const locator = item.acceptedLocatorKinds[j];
        if (typeof locator !== "string" || !ARTIFACT_LOCATOR_SET.has(locator) || locatorSet.has(locator)) {
          locatorKindsOk = false;
          addIssue(
            issues,
            `${path}.acceptedLocatorKinds[${j}]`,
            "invalid_artifact_types",
            "acceptedLocatorKinds must contain unique whitelisted values",
          );
        } else {
          locatorSet.add(locator);
          acceptedLocatorKinds.push(locator as PluginArtifactLocatorKind);
        }
      }
    }

    if (id && title && description.ok && locatorKindsOk) {
      out.push({
        id,
        contributionId: pluginContributionId(namespace, "artifact-type", id),
        title,
        description: description.value,
        acceptedLocatorKinds,
      });
    }
  }
  return out;
}

function validateProjectQuickActions(
  raw: unknown,
  namespace: string,
  hasCapability: boolean,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginProjectQuickActionItem[] {
  const items = prepareContributionArray(
    raw,
    hasCapability,
    "projectQuickActions",
    MAX_PROJECT_QUICK_ACTIONS,
    "invalid_project_quick_actions",
    issues,
  );
  if (!items) return [];
  const out: PluginProjectQuickActionItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const path = `projectQuickActions[${i}]`;
    const item = items[i];
    if (!isPlainRecord(item)) {
      addIssue(issues, path, "invalid_project_quick_actions", "Project quick action must be an object");
      continue;
    }
    checkUnknownKeys(item, PROJECT_QUICK_ACTION_KEYS, path, issues);
    const id = parseUniqueId(item.id, `${path}.id`, "invalid_project_quick_actions", seen, issues);
    const label = parseRequiredText(item.label, 64, sanitizer);
    if (!label) addIssue(issues, `${path}.label`, "invalid_project_quick_actions", "Label must be non-empty (<= 64 chars)");
    const action =
      typeof item.action === "string" && PROJECT_QUICK_ACTION_SET.has(item.action)
        ? (item.action as PluginProjectQuickAction)
        : null;
    if (!action) addIssue(issues, `${path}.action`, "invalid_project_quick_actions", "action is not whitelisted");
    if (id && label && action) {
      out.push({
        id,
        contributionId: pluginContributionId(namespace, "project-quick-action", id),
        label,
        action,
      });
    }
  }
  return out;
}

function validatePermissions(
  raw: unknown,
  capabilities: readonly PluginCapability[],
  issues: PluginValidationIssue[],
): PluginProjectPermission[] {
  const out: PluginProjectPermission[] = [];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PLUGIN_PROJECT_PERMISSIONS.length) {
    addIssue(
      issues,
      "permissions",
      "invalid_permissions",
      `permissions must contain 1..${PLUGIN_PROJECT_PERMISSIONS.length} values`,
    );
    return out;
  }
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const permission = raw[i];
    if (typeof permission !== "string" || !PERMISSION_SET.has(permission)) {
      addIssue(
        issues,
        `permissions[${i}]`,
        "unknown_permission",
        "Unknown project permission is denied",
      );
      continue;
    }
    if (seen.has(permission)) {
      addIssue(issues, `permissions[${i}]`, "invalid_permissions", "permissions must not contain duplicates");
      continue;
    }
    seen.add(permission);
    out.push(permission as PluginProjectPermission);
  }

  for (const [field, contract] of Object.entries(CAPABILITY_CONTRACT)) {
    const hasCapability = capabilities.includes(contract.capability);
    const hasPermission = seen.has(contract.permission);
    if (hasCapability && !hasPermission) {
      addIssue(
        issues,
        field,
        "missing_permission",
        `${field} requires permission "${contract.permission}"`,
      );
    }
    if (hasPermission && !hasCapability) {
      addIssue(
        issues,
        field,
        "invalid_permissions",
        `Permission "${contract.permission}" requires capability "${contract.capability}"`,
      );
    }
  }
  return out;
}

export function validateProjectPluginManifest(
  raw: Record<string, unknown>,
  options: ValidatePluginManifestOptions,
  deps: ProjectManifestValidationDeps,
): PluginValidateResponse {
  const issues: PluginValidationIssue[] = [];
  const namespace = typeof raw.id === "string" && PLUGIN_ID_RE.test(raw.id) ? raw.id : "";

  const rawCapabilities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  const legacyCapabilities = rawCapabilities.filter(
    (capability) => typeof capability === "string" && !PROJECT_CAP_SET.has(capability),
  );
  const baseCapabilities =
    legacyCapabilities.length > 0 ? legacyCapabilities : ["readonly-panel"];
  const baseRaw: Record<string, unknown> = {
    ...raw,
    schemaVersion: "sovrel-plugin-v2",
    capabilities: baseCapabilities,
  };
  for (const key of PLUGIN_V3_ONLY_TOP_KEYS) delete baseRaw[key];

  const base = deps.validateBase(baseRaw);
  if (!base.valid || !base.plugin) return base;

  const capabilities: PluginCapability[] = [];
  const seenCapabilities = new Set<string>();
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) {
    addIssue(issues, "capabilities", "invalid_capabilities", "capabilities must be a non-empty array");
  } else {
    for (let i = 0; i < raw.capabilities.length; i += 1) {
      const capability = raw.capabilities[i];
      if (typeof capability !== "string" || !deps.knownCapabilities.has(capability)) {
        addIssue(issues, `capabilities[${i}]`, "unknown_capability", "Unknown capability is denied");
        continue;
      }
      if (seenCapabilities.has(capability)) {
        addIssue(issues, `capabilities[${i}]`, "invalid_capabilities", "capabilities must not contain duplicates");
        continue;
      }
      seenCapabilities.add(capability);
      capabilities.push(capability as PluginCapability);
    }
  }

  const requirements = parseVersionRequirements(raw.requires, deps.sanitizer, issues);
  if (requirements) {
    const compatibility = negotiateVersionRequirements(requirements, {
      hostApiVersion: options.hostApiVersion,
      contractVersions: options.contractVersions,
    });
    issues.push(...compatibility.issues);
  }

  const permissions = validatePermissions(raw.permissions, capabilities, issues);
  const projectPages = validateProjectPages(
    raw.projectPages,
    namespace,
    capabilities.includes("project-pages"),
    deps.sanitizer,
    issues,
  );
  if (requirements && projectPages.some(page => page.view) &&
      !negotiateVersionRequirements(
        { minHostApiVersion: "1.1.0", contracts: {} },
        { hostApiVersion: requirements.minHostApiVersion },
      ).compatible) {
    addIssue(issues, "requires.minHostApiVersion", "host_version_incompatible",
      "Project context views require declaring host API 1.1.0 or newer");
  }
  const taskFields = validateTaskFields(
    raw.taskFields,
    namespace,
    capabilities.includes("task-fields"),
    deps.sanitizer,
    issues,
  );
  const artifactTypes = validateArtifactTypes(
    raw.artifactTypes,
    namespace,
    capabilities.includes("artifact-types"),
    deps.sanitizer,
    issues,
  );
  const projectQuickActions = validateProjectQuickActions(
    raw.projectQuickActions,
    namespace,
    capabilities.includes("project-quick-actions"),
    deps.sanitizer,
    issues,
  );

  if (!capabilities.some((capability) => PROJECT_CAP_SET.has(capability))) {
    addIssue(
      issues,
      "capabilities",
      "invalid_capabilities",
      "sovrel-plugin-v3 must declare at least one project extension capability",
    );
  }

  if (issues.length > 0 || !requirements) {
    return { valid: false, errors: issues };
  }

  return {
    valid: true,
    plugin: {
      ...base.plugin,
      schemaVersion: PLUGIN_SCHEMA_V3 as PluginSchemaVersion,
      namespace,
      capabilities,
      requires: requirements,
      permissions,
      projectPages,
      taskFields,
      artifactTypes,
      projectQuickActions,
      dirName: base.plugin.dirName,
    },
    errors: [],
  };
}

