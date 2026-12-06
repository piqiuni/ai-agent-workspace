import crypto from "node:crypto";
import fs from "node:fs";
import type { HostRow } from "../db.js";
import {
  getConversationState,
  insertProject,
  insertWorkspace,
  listProjects,
  listWorkspaces,
  saveConversationState,
} from "../db.js";
import { inImmediateTransaction } from "../db/core.js";
import { conversationIdentityKey } from "../contracts.js";
import { listAllLocalPaseoSessions } from "./localPaseoSessions.js";
import { isMeaningfulPaseoTitle } from "./paseoMerge.js";

export interface PaseoImportedWorkspaceInfo {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string;
}

export interface PaseoImportSummary {
  ok: true;
  hostId: string;
  scannedAgents: number;
  addedWorkspaces: number;
  skippedWorkspaces: number;
  syncedTitles: number;
  linkedSessions: number;
  workspaces: PaseoImportedWorkspaceInfo[];
}

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function normalizedHostPath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

function isBroadRootPath(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const comparable = normalizedHostPath(normalized);
  if (homePath && comparable === normalizedHostPath(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function folderBasename(cwd: string): string {
  const name = cwd
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  return (name || "Imported project").slice(0, 100);
}

/**
 * Strictly read-only migration from local `~/.paseo/agents/*\/*.json` into
 * Sovrel's workspaces & conversation custom titles. Never writes or modifies
 * any file inside `~/.paseo`.
 */
export function importLocalPaseoForHost(
  userId: string,
  host: HostRow,
  options: { paseoDir?: string; verifyExistsOnDisk?: boolean } = {},
): PaseoImportSummary {
  const agents = listAllLocalPaseoSessions({ paseoDir: options.paseoDir });
  const verifyExists = options.verifyExistsOnDisk ?? true;

  // Collect unique valid candidate cwds from Paseo agents (newest first).
  const candidateCwds = new Map<string, string>();
  for (const agent of agents) {
    const cwd = agent.cwd?.trim() ?? "";
    if (!cwd || cwd.length > 2048 || cwd.includes("\0") || !isAbsoluteHostPath(cwd)) continue;
    if (isBroadRootPath(cwd, host.config.homePath)) continue;
    if (verifyExists) {
      try {
        if (!fs.statSync(cwd).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    const key = normalizedHostPath(cwd);
    if (!candidateCwds.has(key)) candidateCwds.set(key, cwd);
  }

  // Pick newest Paseo agent per underlying (provider, sessionId) for title sync.
  const newestByUnderlying = new Map<
    string,
    {
      provider: (typeof agents)[number]["underlyingProvider"];
      nativeId: string;
      title: string;
      updatedAt: number;
    }
  >();
  for (const agent of agents) {
    if (!agent.underlyingSessionId) continue;
    const key = `${agent.underlyingProvider}\0${agent.underlyingSessionId}`;
    const updatedAt = agent.updatedAt ?? 0;
    const prev = newestByUnderlying.get(key);
    if (!prev || updatedAt > prev.updatedAt) {
      newestByUnderlying.set(key, {
        provider: agent.underlyingProvider,
        nativeId: agent.underlyingSessionId,
        title: agent.title,
        updatedAt,
      });
    }
  }

  return inImmediateTransaction(() => {
    const existingWorkspaces = listWorkspaces(userId).filter((ws) => ws.hostId === host.id);
    const existingByPath = new Set(
      existingWorkspaces.map((ws) => normalizedHostPath(ws.cwd)),
    );
    const existingProjects = listProjects(userId);
    const projectByNameLower = new Map(
      existingProjects.map((project) => [project.name.trim().toLowerCase(), project]),
    );

    const added: PaseoImportedWorkspaceInfo[] = [];
    let skippedWorkspaces = 0;

    for (const [normKey, cwd] of candidateCwds.entries()) {
      if (existingByPath.has(normKey)) {
        skippedWorkspaces += 1;
        continue;
      }
      const projectName = folderBasename(cwd);
      const nameKey = projectName.trim().toLowerCase();
      let project = projectByNameLower.get(nameKey);
      if (!project) {
        project = insertProject(userId, crypto.randomUUID(), projectName);
        projectByNameLower.set(nameKey, project);
      }
      const workspace = insertWorkspace({
        id: crypto.randomUUID(),
        userId,
        projectId: project.id,
        hostId: host.id,
        cwd,
        branch: null,
        kind: "checkout",
        parentWorkspaceId: null,
      });
      existingByPath.add(normKey);
      added.push({
        id: workspace.id,
        projectId: workspace.projectId,
        cwd: workspace.cwd,
        name: project.name,
      });
    }

    let syncedTitles = 0;
    const linkedSessions = newestByUnderlying.size;

    for (const entry of newestByUnderlying.values()) {
      if (!isMeaningfulPaseoTitle(entry.title)) continue;
      const identityKey = conversationIdentityKey({
        providerId: entry.provider,
        hostId: host.id,
        nativeId: entry.nativeId,
      });
      const current = getConversationState(userId, identityKey);
      const cleanTitle = entry.title.trim().slice(0, 140);
      if (current?.customTitle === cleanTitle) continue;
      saveConversationState({
        userId,
        conversationId: identityKey,
        provider: entry.provider,
        hostId: host.id,
        nativeId: entry.nativeId,
        customTitle: cleanTitle,
      });
      syncedTitles += 1;
    }

    return {
      ok: true,
      hostId: host.id,
      scannedAgents: agents.length,
      addedWorkspaces: added.length,
      skippedWorkspaces,
      syncedTitles,
      linkedSessions,
      workspaces: added,
    };
  });
}
