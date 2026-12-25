import { DEFAULT_DISABLED_PLUGIN_IDS, validatePluginManifest } from "./schema.js";
import { RAW_STARTER_MANIFESTS } from "./starterCatalogData.js";
import type {
  PluginCapability,
  PluginCatalogEntry,
  PluginEntrySlot,
} from "./types.js";

/**
 * ADR 0027 §3 & Issue #106: Zero-network curated static `sovrel-plugin-v2` starter catalog.
 *
 * Bundled directly in server source — never fetched over the network and never
 * auto-written to disk unless explicitly installed via `POST /api/plugins/install`.
 */

export const STARTER_CATALOG_IDS = [
  "incident-runbook",
  "pr-review-prompts",
  "release-checklist",
  "swarm-ops-hud",
  "superpowers-tdd",
  "pair-coding-presets",
  "three-file-planning",
  "security-audit-pack",
  "meetings",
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
    defaultEnabled: !DEFAULT_DISABLED_PLUGIN_IDS.has(entry.id),
    manifest: structuredClone(entry.manifest),
  }));
}
