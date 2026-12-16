import {
  PLUGIN_CAPABILITIES_V1,
  PLUGIN_CAPABILITIES_V2_ONLY,
  PLUGIN_ENTRY_SLOTS,
  PLUGIN_QUICK_ACTIONS,
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
  PLUGIN_TARGET_PROVIDERS,
  SUPPORTED_PLUGIN_SCHEMAS,
  validatePluginManifest,
} from "./schema.js";
import {
  PLUGIN_CONTRACT_VERSIONS,
  PLUGIN_HOST_API_VERSION,
  PLUGIN_PROJECT_CAPABILITIES,
  PLUGIN_PROJECT_PERMISSIONS,
  PLUGIN_PROJECT_QUICK_ACTIONS,
} from "./projectExtensions.js";

export const PLUGIN_CREATION_PROMPT_SCHEMA = "sovrel-plugin-creation-prompt-v1" as const;

export const PLUGIN_CREATION_SAMPLE = {
  schemaVersion: PLUGIN_SCHEMA_V3,
  id: "ai-created-example",
  version: "0.1.0",
  displayName: "AI Created Example",
  description: "Replace this description with the declarative contribution purpose.",
  entrySlot: "extensions",
  requires: {
    minHostApiVersion: PLUGIN_HOST_API_VERSION,
    contracts: PLUGIN_CONTRACT_VERSIONS,
  },
  capabilities: [
    "readonly-panel",
    "project-pages",
    "task-fields",
    "artifact-types",
    "project-quick-actions",
  ],
  permissions: [
    "project.page.read",
    "project.task-field.declare",
    "project.artifact-type.declare",
    "project.quick-action.invoke",
  ],
  panelSummary: "Read-only example summary. Never include secrets or private paths.",
  projectPages: [
    {
      id: "example-overview",
      title: "Example overview",
      description: "Read-only project page placeholder.",
      slot: "project-overview",
    },
  ],
  taskFields: [
    {
      id: "example-field",
      label: "Example field",
      description: "Declarative project-owned field placeholder.",
      valueType: "text",
    },
  ],
  artifactTypes: [
    {
      id: "example-report",
      title: "Example report",
      description: "Declarative artifact type placeholder.",
      acceptedLocatorKinds: ["file", "report"],
    },
  ],
  projectQuickActions: [
    {
      id: "open-example-tasks",
      label: "Open example tasks",
      action: "open-project-tasks",
    },
  ],
} as const;

export interface PluginCreationPromptOptions {
  entrySlot?: (typeof PLUGIN_ENTRY_SLOTS)[number];
}

export interface PluginCreationPromptResponse {
  schemaVersion: typeof PLUGIN_CREATION_PROMPT_SCHEMA;
  prompt: string;
  sampleManifest: unknown;
  sampleValidation: {
    valid: boolean;
    errors: readonly string[];
  };
  supportedSchemas: readonly string[];
}

function capabilityLines(): string[] {
  const lines = [
    `- v1: ${PLUGIN_CAPABILITIES_V1.join(", ")}`,
    `- v2 adds: ${PLUGIN_CAPABILITIES_V2_ONLY.join(", ")}`,
    `- v3 adds project declarations: ${PLUGIN_PROJECT_CAPABILITIES.join(", ")}`,
    `- project permissions (exact minimum union): ${PLUGIN_PROJECT_PERMISSIONS.join(", ")}`,
    `- project quick actions: ${PLUGIN_PROJECT_QUICK_ACTIONS.join(", ")}`,
    `- quick actions: ${PLUGIN_QUICK_ACTIONS.join(", ")}`,
    `- prompt targetProvider: ${PLUGIN_TARGET_PROVIDERS.join(", ")}`,
  ];
  return lines;
}

export function buildPluginCreationPrompt(
  options: PluginCreationPromptOptions = {},
): PluginCreationPromptResponse {
  const entrySlot = options.entrySlot ?? "extensions";
  const sampleManifest = {
    ...PLUGIN_CREATION_SAMPLE,
    entrySlot,
  };
  const validation = validatePluginManifest(sampleManifest);
  const prompt = [
    "Create one Sovrel declarative plugin manifest.",
    "",
    "Context placeholders:",
    `- <EXTENSION_SLOT>: ${entrySlot} (allowed: ${PLUGIN_ENTRY_SLOTS.join(", ")})`,
    "- <PROJECT_ID>: optional opaque project UUID for a project grant. Never invent, print, or substitute a user path, secret, token, cookie, or Git credential.",
    "",
    "Output contract:",
    "- Return exactly one JSON object and nothing else.",
    "- Write it to ${CODEX_HUB_DATA}/plugins/<plugin-id>/plugin.json. Use the same lowercase id as the namespace.",
    "- Do not add scripts, HTML, dynamic imports, eval, child processes, network fetchers, route handlers, or executable code.",
    "- Do not declare or request undeclared permissions. A manifest is declarative data only.",
    "- Keep the serialized file at or below 16384 bytes.",
    "- Use the existing validator: node scripts/validate-plugin.mjs <file-or-dir> --json",
    "",
    `Supported schema versions: ${SUPPORTED_PLUGIN_SCHEMAS.join(", ")}.`,
    `Legacy v1 and v2 remain valid without project contributions; use ${PLUGIN_SCHEMA_V3} for project pages, task fields, artifact types, or project quick actions.`,
    `Legacy names still appear as ${PLUGIN_SCHEMA_V1} and ${PLUGIN_SCHEMA_V2}.`,
    "",
    "Allowed contributions and permissions:",
    ...capabilityLines(),
    "",
    "Lifecycle and controlled endpoints:",
    "- Validate without writing: POST /api/plugins/validate {\"manifest\": <object>}",
    "- Preview install without writing: POST /api/plugins/control/preview-install {\"manifest\": <object>}",
    "- Install: POST /api/plugins/control/install {\"manifest\": <object>, \"expectedDigest\": \"<preview digest>\", \"confirmed\": true, \"overwrite\": false}",
    "- Enable or disable an installed plugin: POST /api/plugins/control/<plugin-id>/enable or /disable",
    "- Uninstall: DELETE /api/plugins/<plugin-id>",
    "- Project grants remain the sole project authorization: POST /api/projects/<PROJECT_ID>/extensions/grants.",
    "- Never replay an unknown write. Re-run preview before retrying after a conflict or unknown outcome.",
    "",
    "Validation sample (replace text and ids before installation):",
    JSON.stringify(sampleManifest, null, 2),
    "",
    "Acceptance rule: the sample must pass the validator and preview-install before installation. The manifest cannot bypass Gateway login, CSRF, Host/Workspace checks, approvals, or ADR 0031 project grants.",
  ].join("\n");

  return {
    schemaVersion: PLUGIN_CREATION_PROMPT_SCHEMA,
    prompt,
    sampleManifest,
    sampleValidation: {
      valid: validation.valid,
      errors: validation.errors.map((issue) => `${issue.code}: ${issue.message}`),
    },
    supportedSchemas: [...SUPPORTED_PLUGIN_SCHEMAS],
  };
}
