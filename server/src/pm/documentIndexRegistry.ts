import { ProjectDocumentIndex } from "./documentIndex.js";
import { resolveProjectPmContext } from "./workspaceCoupling.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";

interface Entry {
  signature: string;
  index: ProjectDocumentIndex;
  idle: ReturnType<typeof setTimeout>;
  leases: Set<string>;
}

const indexes = new Map<string, Entry>();
const IDLE_MS = 5 * 60_000;
const keyFor = (userId: string, projectId: string) => JSON.stringify([userId, projectId]);

export function closeProjectDocumentIndex(userId: string, projectId: string): void {
  const key = keyFor(userId, projectId);
  const entry = indexes.get(key);
  if (!entry) return;
  clearTimeout(entry.idle);
  entry.index.close();
  indexes.delete(key);
}

export function closeAllProjectDocumentIndexes(): void {
  for (const entry of indexes.values()) {
    clearTimeout(entry.idle);
    entry.index.close();
  }
  indexes.clear();
}

export function getProjectDocumentIndex(userId: string, projectId: string): ProjectDocumentIndex {
  const key = keyFor(userId, projectId);
  let context;
  try {
    context = resolveProjectPmContext(userId, projectId);
  } catch (error) {
    closeProjectDocumentIndex(userId, projectId);
    throw error;
  }
  if (!context.localRoot || !context.definition) {
    closeProjectDocumentIndex(userId, projectId);
    throw new McpSkillsError("Verified Markdown project source required", 409, "config_source_ambiguous");
  }
  const paths = context.definition.definition.documentPaths;
  const signature = JSON.stringify([context.definition.workspaceId, context.localRoot, paths]);
  let entry = indexes.get(key);
  if (entry && entry.signature !== signature) {
    closeProjectDocumentIndex(userId, projectId);
    entry = undefined;
  }
  const idle = setTimeout(() => closeProjectDocumentIndex(userId, projectId), IDLE_MS);
  idle.unref();
  if (entry) {
    clearTimeout(entry.idle);
    entry.idle = idle;
    return entry.index;
  }
  const index = new ProjectDocumentIndex(context.localRoot, paths);
  indexes.set(key, { signature, index, idle, leases: new Set() });
  return index;
}

export function acquireDocumentIndexLease(userId: string, projectId: string, lease: string): void {
  getProjectDocumentIndex(userId, projectId);
  indexes.get(keyFor(userId, projectId))!.leases.add(lease);
}

export function releaseDocumentIndexLease(userId: string, projectId: string, lease: string): void {
  const entry = indexes.get(keyFor(userId, projectId));
  if (!entry || !entry.leases.delete(lease)) return;
  if (entry.leases.size === 0) closeProjectDocumentIndex(userId, projectId);
}
