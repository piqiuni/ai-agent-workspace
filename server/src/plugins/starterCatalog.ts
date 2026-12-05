import { PLUGIN_SCHEMA_V2, validatePluginManifest } from "./schema.js";
import type {
  PluginCapability,
  PluginCatalogEntry,
  PluginEntrySlot,
} from "./types.js";

/**
 * ADR 0027 §3: Zero-network curated static `sovrel-plugin-v2` starter catalog.
 *
 * Bundled directly in server source — never fetched over the network and never
 * auto-written to disk unless explicitly installed via `POST /api/plugins/install`.
 */

export const STARTER_CATALOG_IDS = [
  "incident-runbook",
  "pr-review-prompts",
  "release-checklist",
  "swarm-ops-hud",
] as const;

export type StarterCatalogId = (typeof STARTER_CATALOG_IDS)[number];

interface StaticCatalogDefinition {
  id: StarterCatalogId;
  version: string;
  displayName: string;
  description: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  manifest: Record<string, unknown>;
}

const INCIDENT_RUNBOOK_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "incident-runbook",
  version: "1.0.0",
  displayName: "Incident Runbook",
  description:
    "On-call incident triage guidance, curated HTTPS status links, and quick jump to node diagnostics.",
  entrySlot: "extensions",
  capabilities: ["readonly-panel", "links-group", "quick-action"],
  panelSummary:
    "Before mitigating an incident: 1) confirm affected hosts and recent deploys, 2) capture failing logs or metrics, 3) verify rollback or hotfix scope with a human reviewer before applying changes.",
  quickAction: "open-nodes",
  quickActionLabel: "Inspect Hosts & Nodes",
  links: [
    {
      label: "Service Status Dashboard",
      url: "https://status.example.com",
      description: "Live uptime and active incident announcements",
    },
    {
      label: "On-Call Runbook Portal",
      url: "https://runbooks.example.com/incidents",
      description: "Standard escalation playbooks and rollback steps",
    },
    {
      label: "Telemetry & Error Explorer",
      url: "https://metrics.example.com/overview",
      description: "Read-only latency, saturation, and error rate charts",
    },
  ],
};

const PR_REVIEW_PROMPTS_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "pr-review-prompts",
  version: "1.0.0",
  displayName: "PR Review Prompts",
  description:
    "Curated code review, security boundary audit, and regression checklist prompt templates for Composer drafts.",
  entrySlot: "extensions",
  capabilities: ["prompt-templates"],
  promptTemplates: [
    {
      id: "diff-correctness-review",
      title: "Diff Correctness & Edge-Case Audit",
      description:
        "Review staged or branch changes for bugs, race conditions, and missing edge cases without editing code.",
      category: "review",
      targetProvider: "any",
      prompt:
        "Review the current git diff in read-only mode:\n1. Identify concrete correctness bugs, unhandled error paths, or concurrency races.\n2. Flag contract mismatches between API payloads and callers.\n3. Cite exact file paths and line numbers, ordered by severity.",
    },
    {
      id: "security-boundary-check",
      title: "Security & Auth Boundary Review",
      description:
        "Inspect route auth, CSRF checks, path-fencing, symlink safety, and secret redaction.",
      category: "security",
      targetProvider: "codex",
      prompt:
        "Audit all changed files for security regressions:\n- Verify authentication and CSRF enforcement on mutating endpoints.\n- Check filesystem operations for path traversal, symlink escape, and size limits.\n- Confirm logs and error payloads never expose local absolute paths or credentials.",
    },
    {
      id: "regression-test-gap-check",
      title: "Regression Test Gap Analysis",
      description:
        "Identify untested branches and propose minimal high-signal unit tests.",
      category: "testing",
      targetProvider: "claude",
      prompt:
        "Inspect the modified modules and their accompanying test suites:\n1. List boundary conditions and failure modes lacking test coverage.\n2. Propose focused deterministic unit tests without introducing flaky timers or network calls.",
    },
  ],
};

const RELEASE_CHECKLIST_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "release-checklist",
  version: "1.0.0",
  displayName: "Release Checklist",
  description:
    "Pre-release verification workflow presets, approval/delegation status cards, and quick navigation to Orchestrate.",
  entrySlot: "extensions",
  capabilities: ["workflow-presets", "status-widgets", "quick-action"],
  quickAction: "open-orchestrate",
  quickActionLabel: "Open Orchestrate",
  workflowPresets: [
    {
      id: "pre-release-verify",
      title: "Pre-Release Full Gate Verification",
      description:
        "Prefill a read-only verification delegation to run typecheck, tests, line-limit, and i18n checks.",
      role: "release-verifier",
      instructions:
        "In an isolated workspace, run the full release verification gate and summarize pass/fail evidence with command outputs. Do not modify files, commit, push, or tag.",
      suggestedChecks: [
        "npm run typecheck",
        "npm test",
        "npm run check:lines",
        "npm run check:i18n",
      ],
    },
    {
      id: "release-notes-audit",
      title: "Release Scope & Breaking-Change Audit",
      description:
        "Prefill a delegation to cross-check recent commits against docs and ADR contracts.",
      role: "release-auditor",
      instructions:
        "Compare recent commits since the previous release tag against ADRs and user-facing docs. Highlight breaking changes, schema updates, and migration notes for human release approval.",
      suggestedChecks: ["git log --oneline -n 20", "npm run build"],
    },
  ],
  statusWidgets: [
    {
      id: "release-pending-approvals",
      title: "Pending Approvals",
      source: "pending-approvals",
      subtitle: "Confirm open approvals before cutting a release",
    },
    {
      id: "release-recent-delegations",
      title: "Recent Delegations",
      source: "recent-delegations",
      subtitle: "Latest verification and worker execution outcomes",
    },
  ],
};

const SWARM_OPS_HUD_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "swarm-ops-hud",
  version: "1.0.0",
  displayName: "Swarm Ops HUD",
  description:
    "Read-only collaboration channel status cards for Swarm activity and host fleet health with quick worker access.",
  entrySlot: "collab",
  capabilities: ["status-widgets", "quick-action", "readonly-panel"],
  panelSummary:
    "Read-only operational overview for human-led coordination. Inspect Swarm member activity and host health here before dispatching or reviewing worker changes.",
  quickAction: "open-workers",
  quickActionLabel: "Open Worker Queue",
  statusWidgets: [
    {
      id: "collab-swarm-summary",
      title: "Swarm Activity Summary",
      source: "swarm-summary",
      subtitle: "Active members, waiting peers, and plan progress",
    },
    {
      id: "collab-host-health",
      title: "Host Fleet Health",
      source: "host-health",
      subtitle: "Online host count and read-only telemetry status",
    },
  ],
};

const RAW_STARTER_MANIFESTS: readonly Record<string, unknown>[] = [
  INCIDENT_RUNBOOK_MANIFEST,
  PR_REVIEW_PROMPTS_MANIFEST,
  RELEASE_CHECKLIST_MANIFEST,
  SWARM_OPS_HUD_MANIFEST,
];

function buildStaticCatalogDefinitions(): readonly StaticCatalogDefinition[] {
  const entries: StaticCatalogDefinition[] = [];
  for (const manifest of RAW_STARTER_MANIFESTS) {
    const validated = validatePluginManifest(manifest);
    if (!validated.valid || !validated.plugin) {
      throw new Error(
        `Invalid built-in starter catalog manifest: ${validated.errors
          .map((e) => `${e.path}:${e.code}`)
          .join(", ")}`,
      );
    }
    const plugin = validated.plugin;
    entries.push({
      id: plugin.id as StarterCatalogId,
      version: plugin.version,
      displayName: plugin.displayName,
      description: plugin.description,
      entrySlot: plugin.entrySlot,
      capabilities: [...plugin.capabilities],
      manifest,
    });
  }
  return entries;
}

const STATIC_CATALOG: readonly StaticCatalogDefinition[] = buildStaticCatalogDefinitions();
const STATIC_CATALOG_BY_ID = new Map<string, StaticCatalogDefinition>(
  STATIC_CATALOG.map((entry) => [entry.id, entry]),
);

export function listStarterCatalogManifests(): Record<string, unknown>[] {
  return STATIC_CATALOG.map((entry) => structuredClone(entry.manifest));
}

export function findStarterCatalogManifest(catalogId: string): Record<string, unknown> | null {
  const entry = STATIC_CATALOG_BY_ID.get(catalogId);
  return entry ? structuredClone(entry.manifest) : null;
}

export function buildPluginCatalog(installedIds: ReadonlySet<string>): PluginCatalogEntry[] {
  return STATIC_CATALOG.map((entry) => ({
    id: entry.id,
    version: entry.version,
    displayName: entry.displayName,
    description: entry.description,
    entrySlot: entry.entrySlot,
    capabilities: [...entry.capabilities],
    installed: installedIds.has(entry.id),
    manifest: structuredClone(entry.manifest),
  }));
}
