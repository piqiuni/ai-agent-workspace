import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_LINKS_GROUP,
  MAX_MANIFEST_BYTES,
  MAX_PROMPT_TEMPLATES,
  MAX_STATUS_WIDGETS,
  MAX_SUGGESTED_CHECKS,
  MAX_WORKFLOW_PRESETS,
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  STARTER_CATALOG_IDS,
  buildPluginCatalog,
  listStarterCatalogManifests,
  validatePluginManifest,
} from "../src/plugins/manifestDiscovery.js";

function baseV2Manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "ops-workbench",
    version: "2.0.0",
    displayName: "Ops Workbench",
    description: "Declarative v2 plugin fixture.",
    entrySlot: "extensions",
    capabilities: [
      "readonly-panel",
      "external-link",
      "quick-action",
      "prompt-templates",
      "workflow-presets",
      "status-widgets",
      "links-group",
    ],
    panelSummary: "Read-only panel note.",
    externalUrl: "https://status.example.com",
    externalLabel: "Status",
    quickAction: "open-orchestrate",
    quickActionLabel: "Orchestrate",
    promptTemplates: [
      {
        id: "triage-bug",
        title: "Triage Bug",
        description: "Analyze bug without editing files",
        category: "incident",
        prompt: "Step 1: inspect logs.\nStep 2: list root causes.",
      },
    ],
    workflowPresets: [
      {
        id: "release-verify",
        title: "Release Verify",
        description: "Run release verification commands",
        role: "verifier",
        instructions: "Run checks in isolated worktree.\nReport pass/fail.",
        suggestedChecks: ["npm run typecheck", "npm test"],
      },
    ],
    statusWidgets: [
      {
        id: "fleet-health",
        title: "Fleet Health",
        source: "host-health",
        subtitle: "Online host summary",
      },
    ],
    links: [
      {
        label: "Runbooks",
        url: "https://runbooks.example.com/ops",
        description: "Primary playbooks",
      },
    ],
    ...overrides,
  };
}

test("v1 manifests remain 100% compatible and normalize empty v2 contribution arrays", () => {
  const result = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V1,
    id: "legacy-v1",
    version: "1.0.0",
    displayName: "Legacy V1",
    description: "Classic v1 manifest",
    entrySlot: "extensions",
    capabilities: ["readonly-panel", "external-link", "quick-action"],
    panelSummary: "Hello from v1",
    externalUrl: "https://example.com/docs",
    externalLabel: "Docs",
    quickAction: "open-sessions",
    quickActionLabel: "Sessions",
  });
  assert.equal(result.valid, true);
  assert.ok(result.plugin);
  assert.equal(result.plugin.schemaVersion, PLUGIN_SCHEMA_V1);
  assert.deepEqual(result.plugin.promptTemplates, []);
  assert.deepEqual(result.plugin.workflowPresets, []);
  assert.deepEqual(result.plugin.statusWidgets, []);
  assert.deepEqual(result.plugin.links, []);
});

test("v1 manifest rejects every v2-only capability and top-level field with v2_feature_requires_v2_schema", () => {
  const v2Caps = ["prompt-templates", "workflow-presets", "status-widgets", "links-group"];
  for (const cap of v2Caps) {
    const res = validatePluginManifest({
      schemaVersion: PLUGIN_SCHEMA_V1,
      id: "v1-bad-cap",
      version: "1.0.0",
      displayName: "Bad Cap",
      description: "Uses v2 capability in v1",
      entrySlot: "extensions",
      capabilities: [cap],
    });
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.code === "v2_feature_requires_v2_schema"));
  }

  const v2Fields: Array<[string, unknown]> = [
    ["promptTemplates", []],
    ["workflowPresets", []],
    ["statusWidgets", []],
    ["links", []],
  ];
  for (const [field, value] of v2Fields) {
    const res = validatePluginManifest({
      schemaVersion: PLUGIN_SCHEMA_V1,
      id: "v1-bad-field",
      version: "1.0.0",
      displayName: "Bad Field",
      description: "Uses v2 field in v1",
      entrySlot: "extensions",
      capabilities: ["readonly-panel"],
      [field]: value,
    });
    assert.equal(res.valid, false);
    assert.equal(res.errors[0]?.path, field);
    assert.equal(res.errors[0]?.code, "v2_feature_requires_v2_schema");
  }
});

test("v2 manifest validates all 7 capabilities, defaults targetProvider to any, and preserves multiline text", () => {
  const res = validatePluginManifest(baseV2Manifest());
  assert.equal(res.valid, true);
  assert.ok(res.plugin);
  assert.equal(res.plugin.schemaVersion, PLUGIN_SCHEMA_V2);
  assert.equal(res.plugin.promptTemplates[0]?.targetProvider, "any");
  assert.match(res.plugin.promptTemplates[0]?.prompt ?? "", /\n/);
  assert.match(res.plugin.workflowPresets[0]?.instructions ?? "", /\n/);
  assert.deepEqual(res.plugin.workflowPresets[0]?.suggestedChecks, ["npm run typecheck", "npm test"]);
  assert.equal(res.plugin.statusWidgets[0]?.source, "host-health");
  assert.equal(res.plugin.links[0]?.url, "https://runbooks.example.com/ops");
});

test("bidirectional capability and field checks fail closed for all v2 contribution points", () => {
  // Missing array when capability is declared
  for (const [cap, field, expectedCode] of [
    ["prompt-templates", "promptTemplates", "invalid_prompt_templates"],
    ["workflow-presets", "workflowPresets", "invalid_workflow_presets"],
    ["status-widgets", "statusWidgets", "invalid_status_widgets"],
    ["links-group", "links", "invalid_links_group"],
  ] as const) {
    const missing = validatePluginManifest({
      schemaVersion: PLUGIN_SCHEMA_V2,
      id: "missing-contrib",
      version: "1.0.0",
      displayName: "Missing",
      description: "",
      entrySlot: "extensions",
      capabilities: [cap],
    });
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.path === field && e.code === expectedCode));

    const empty = validatePluginManifest({
      schemaVersion: PLUGIN_SCHEMA_V2,
      id: "empty-contrib",
      version: "1.0.0",
      displayName: "Empty",
      description: "",
      entrySlot: "extensions",
      capabilities: [cap],
      [field]: [],
    });
    assert.equal(empty.valid, false);
    assert.ok(empty.errors.some((e) => e.path === field && e.code === expectedCode));
  }

  // Providing field without declaring capability
  const undeclared = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "undeclared-contrib",
    version: "1.0.0",
    displayName: "Undeclared",
    description: "",
    entrySlot: "extensions",
    capabilities: ["readonly-panel"],
    links: [{ label: "Docs", url: "https://example.com" }],
  });
  assert.equal(undeclared.valid, false);
  assert.ok(undeclared.errors.some((e) => e.path === "links" && e.code === "invalid_links_group"));
});

test("v2 contribution limits, enums, duplicate item IDs, unknown fields, and unsafe URLs are rejected", () => {
  // 17 promptTemplates (> 16)
  const tooManyPrompts = validatePluginManifest(
    baseV2Manifest({
      capabilities: ["prompt-templates"],
      panelSummary: undefined,
      externalUrl: undefined,
      externalLabel: undefined,
      quickAction: undefined,
      quickActionLabel: undefined,
      workflowPresets: undefined,
      statusWidgets: undefined,
      links: undefined,
      promptTemplates: Array.from({ length: MAX_PROMPT_TEMPLATES + 1 }, (_, i) => ({
        id: `tpl-${i}`,
        title: `Template ${i}`,
        prompt: "Check diff",
      })),
    }),
  );
  assert.equal(tooManyPrompts.valid, false);
  assert.ok(tooManyPrompts.errors.some((e) => e.code === "invalid_prompt_templates"));

  // prompt > 4000 chars, duplicate id, invalid targetProvider, control char, unknown field
  const badPromptDetails = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "bad-prompts",
    version: "1.0.0",
    displayName: "Bad Prompts",
    description: "",
    entrySlot: "extensions",
    capabilities: ["prompt-templates"],
    promptTemplates: [
      {
        id: "dup-tpl",
        title: "One",
        prompt: "a".repeat(4001),
        targetProvider: "unknown-ai",
        extraEvil: true,
      },
      {
        id: "dup-tpl",
        title: "Two\u0007",
        prompt: "valid",
      },
    ],
  });
  assert.equal(badPromptDetails.valid, false);
  assert.ok(badPromptDetails.errors.some((e) => e.code === "unknown_field"));
  assert.ok(badPromptDetails.errors.some((e) => e.path === "promptTemplates[0].prompt"));
  assert.ok(badPromptDetails.errors.some((e) => e.path === "promptTemplates[0].targetProvider"));
  assert.ok(badPromptDetails.errors.some((e) => e.path === "promptTemplates[1].id"));
  assert.ok(badPromptDetails.errors.some((e) => e.path === "promptTemplates[1].title"));

  // workflowPresets > 8 & suggestedChecks > 6
  const tooManyWorkflows = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "too-many-wf",
    version: "1.0.0",
    displayName: "Too Many WF",
    description: "",
    entrySlot: "extensions",
    capabilities: ["workflow-presets"],
    workflowPresets: Array.from({ length: MAX_WORKFLOW_PRESETS + 1 }, (_, i) => ({
      id: `wf-${i}`,
      title: `Workflow ${i}`,
      role: "tester",
      instructions: "Run checks",
    })),
  });
  assert.equal(tooManyWorkflows.valid, false);
  assert.ok(tooManyWorkflows.errors.some((e) => e.code === "invalid_workflow_presets"));

  const tooManyChecks = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "too-many-checks",
    version: "1.0.0",
    displayName: "Too Many Checks",
    description: "",
    entrySlot: "extensions",
    capabilities: ["workflow-presets"],
    workflowPresets: [
      {
        id: "wf-1",
        title: "Workflow",
        role: "tester",
        instructions: "Run checks",
        suggestedChecks: Array.from({ length: MAX_SUGGESTED_CHECKS + 1 }, (_, i) => `cmd-${i}`),
      },
    ],
  });
  assert.equal(tooManyChecks.valid, false);
  assert.ok(tooManyChecks.errors.some((e) => e.path === "workflowPresets[0].suggestedChecks"));

  // statusWidgets > 4 & invalid source
  const badWidgets = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "bad-widgets",
    version: "1.0.0",
    displayName: "Bad Widgets",
    description: "",
    entrySlot: "collab",
    capabilities: ["status-widgets"],
    statusWidgets: [
      { id: "w-1", title: "Custom API", source: "https://evil.example/poll" },
    ],
  });
  assert.equal(badWidgets.valid, false);
  assert.ok(badWidgets.errors.some((e) => e.path === "statusWidgets[0].source" && e.code === "invalid_status_widgets"));

  const tooManyWidgets = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "too-many-widgets",
    version: "1.0.0",
    displayName: "Too Many Widgets",
    description: "",
    entrySlot: "collab",
    capabilities: ["status-widgets"],
    statusWidgets: Array.from({ length: MAX_STATUS_WIDGETS + 1 }, (_, i) => ({
      id: `w-${i}`,
      title: `W ${i}`,
      source: "host-health",
    })),
  });
  assert.equal(tooManyWidgets.valid, false);
  assert.ok(tooManyWidgets.errors.some((e) => e.code === "invalid_status_widgets"));

  // links > 8 & forbidden URL protocols / embedded credentials
  const tooManyLinks = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "too-many-links",
    version: "1.0.0",
    displayName: "Too Many Links",
    description: "",
    entrySlot: "extensions",
    capabilities: ["links-group"],
    links: Array.from({ length: MAX_LINKS_GROUP + 1 }, (_, i) => ({
      label: `Link ${i}`,
      url: `https://example.com/${i}`,
    })),
  });
  assert.equal(tooManyLinks.valid, false);
  assert.ok(tooManyLinks.errors.some((e) => e.code === "invalid_links_group"));

  for (const badUrl of [
    "http://example.com",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "https://user:pass@example.com/secret",
    "https://user@example.com/secret",
  ]) {
    const res = validatePluginManifest({
      schemaVersion: PLUGIN_SCHEMA_V2,
      id: "unsafe-link",
      version: "1.0.0",
      displayName: "Unsafe Link",
      description: "",
      entrySlot: "extensions",
      capabilities: ["links-group"],
      links: [{ label: "Bad", url: badUrl }],
    });
    assert.equal(res.valid, false, `URL should be rejected: ${badUrl}`);
    assert.ok(res.errors.some((e) => e.path === "links[0].url" && e.code === "invalid_links_group"));
  }
});

test("text fields redact embedded secrets and absolute local paths via output firewall", () => {
  const res = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "redaction-check",
    version: "1.0.0",
    displayName: "Redaction Check",
    description: "Inspect /Users/alice/secret.db safely",
    entrySlot: "extensions",
    capabilities: ["prompt-templates"],
    promptTemplates: [
      {
        id: "safe-tpl",
        title: "Safe Prompt",
        prompt: "Never send token=supersecretvalue123 or C:\\Users\\alice\\keys\\id_rsa",
      },
    ],
  });
  assert.equal(res.valid, true);
  assert.ok(res.plugin);
  assert.equal(res.plugin.description.includes("/Users/alice"), false);
  assert.equal(res.plugin.promptTemplates[0]?.prompt.includes("supersecretvalue123"), false);
  assert.equal(res.plugin.promptTemplates[0]?.prompt.includes("C:\\Users\\alice"), false);
});

test("all 9 built-in curated starter catalog manifests pass strict schema validation and <= 16 KiB", () => {
  const manifests = listStarterCatalogManifests();
  assert.equal(manifests.length, 9);
  assert.deepEqual(
    manifests.map((m) => m.id),
    [...STARTER_CATALOG_IDS],
  );

  for (const manifest of manifests) {
    const bytes = Buffer.byteLength(JSON.stringify(manifest, null, 2), "utf8");
    assert.ok(bytes <= MAX_MANIFEST_BYTES, `${String(manifest.id)} exceeds 16 KiB`);
    const validated = validatePluginManifest(manifest);
    assert.equal(validated.valid, true, `${String(manifest.id)} failed: ${JSON.stringify(validated.errors)}`);
    assert.equal(validated.plugin?.schemaVersion, PLUGIN_SCHEMA_V2);
  }

  const catalog = buildPluginCatalog(new Set(["incident-runbook", "swarm-ops-hud", "security-audit-pack"]));
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("incident-runbook")?.installed, true);
  assert.equal(byId.get("pr-review-prompts")?.installed, false);
  assert.equal(byId.get("release-checklist")?.installed, false);
  assert.equal(byId.get("swarm-ops-hud")?.installed, true);
  assert.equal(byId.get("swarm-ops-hud")?.entrySlot, "collab");
  assert.equal(byId.get("superpowers-tdd")?.installed, false);
  assert.equal(byId.get("pair-coding-presets")?.installed, false);
  assert.equal(byId.get("three-file-planning")?.installed, false);
  assert.equal(byId.get("security-audit-pack")?.installed, true);
  assert.equal(byId.get("meetings")?.installed, false);
  assert.equal(byId.get("meetings")?.defaultEnabled, false);
  assert.equal(byId.get("incident-runbook")?.defaultEnabled, true);

  const securityPack = validatePluginManifest(byId.get("security-audit-pack")!.manifest);
  assert.equal(securityPack.valid, true);
  assert.ok(
    securityPack.plugin?.statusWidgets.some((widget) => widget.source === "usage-summary"),
    "security-audit-pack must include a usage-summary status widget",
  );

  // Returned catalog manifests must be deep clones
  byId.get("incident-runbook")!.manifest.id = "mutated";
  assert.equal(buildPluginCatalog(new Set()).find((c) => c.id === "incident-runbook")?.manifest.id, "incident-runbook");
});

test("docs/PLUGINS.md documented v2 and v3 manifests pass strict schema validation", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const docPath = path.resolve(here, "../../docs/PLUGINS.md");
  const markdown = fs.readFileSync(docPath, "utf8");
  const manifests = [...markdown.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)]
    .map((match) => JSON.parse(match[1]!) as Record<string, unknown>)
    .filter((value) => typeof value.schemaVersion === "string");
  const v2 = manifests.find((value) => value.schemaVersion === PLUGIN_SCHEMA_V2);
  const v3 = manifests.find((value) => value.schemaVersion === "sovrel-plugin-v3");
  assert.ok(v2, "Expected a v2 manifest example in docs/PLUGINS.md");
  assert.ok(v3, "Expected a v3 manifest example in docs/PLUGINS.md");

  const validatedV2 = validatePluginManifest(v2);
  assert.equal(validatedV2.valid, true, JSON.stringify(validatedV2.errors));
  assert.equal(validatedV2.plugin?.capabilities.length, 7);

  const validatedV3 = validatePluginManifest(v3);
  assert.equal(validatedV3.valid, true, JSON.stringify(validatedV3.errors));
  assert.equal(validatedV3.plugin?.capabilities.length, 4);
});
