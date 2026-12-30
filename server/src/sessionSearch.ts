import fs from "node:fs";
import type { HostRow, WorkspaceRow } from "./db.js";
import { PROVIDER_IDS, type ProviderId } from "./contracts.js";
import { discoverIndexedSessions } from "./sessionIndex.js";
import { findLocalRolloutPath } from "./sessions/read.js";
import { resolveLocalAgyTranscriptFile } from "./sessions/localAgySessions.js";
import type { IndexedSession } from "./routes/conversationIndexState.js";
import type { SessionDiscoveryWarning } from "./routes/conversationDiscoveryHelpers.js";

const CONTENT_SCAN_MAX_BYTES = 64 * 1024;
const CONTENT_SCAN_MAX_SESSIONS = 25;
const CONTENT_SCAN_DEADLINE_MS = 200;

export interface ParsedSessionSearchQuery {
  terms: string[];
  hostToken: string | null;
  projectToken: string | null;
  providerToken: ProviderId | null;
  statusToken: string | null;
  archivedToken: "0" | "1" | "all" | null;
  unreadOnly: boolean;
  tags: string[];
}

export type SearchMatchedField =
  | "title"
  | "tags"
  | "project"
  | "workspace"
  | "preview"
  | "host"
  | "model"
  | "id"
  | "content";

export interface RankedSessionSearchResult {
  session: IndexedSession;
  score: number;
  matchedFields: SearchMatchedField[];
  snippet: string | null;
}

const VALID_STATUSES = new Set(["running", "waiting", "idle", "error", "unknown"]);

export function parseSessionSearchQuery(rawQuery: string): ParsedSessionSearchQuery {
  const out: ParsedSessionSearchQuery = {
    terms: [],
    hostToken: null,
    projectToken: null,
    providerToken: null,
    statusToken: null,
    archivedToken: null,
    unreadOnly: false,
    tags: [],
  };
  const trimmed = rawQuery.trim().slice(0, 200);
  if (!trimmed) return out;
  for (const part of trimmed.split(/\s+/)) {
    const colon = part.indexOf(":");
    if (colon > 0 && colon < part.length - 1) {
      const key = part.slice(0, colon).toLowerCase();
      const val = part.slice(colon + 1).trim();
      const valLower = val.toLowerCase();
      if (key === "host") {
        out.hostToken = val;
        continue;
      }
      if (key === "project" || key === "proj") {
        out.projectToken = val;
        continue;
      }
      if (key === "provider" || key === "agent") {
        if (valLower === "claude") out.providerToken = "claude-code";
        else if (PROVIDER_IDS.includes(valLower as ProviderId)) {
          out.providerToken = valLower as ProviderId;
        }
        continue;
      }
      if (key === "status" && VALID_STATUSES.has(valLower)) {
        out.statusToken = valLower;
        continue;
      }
      if (key === "is") {
        if (valLower === "archived") out.archivedToken = "1";
        else if (valLower === "active" || valLower === "open") out.archivedToken = "0";
        else if (valLower === "all") out.archivedToken = "all";
        else if (valLower === "unread") out.unreadOnly = true;
        continue;
      }
      if (key === "tag") {
        out.tags.push(valLower);
        continue;
      }
    }
    out.terms.push(part.toLowerCase());
  }
  return out;
}

function buildSnippetAround(text: string, term: string, radius = 56): string | null {
  if (!text || !term) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(clean.length, idx + term.length + radius);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

function readTailUtf8(filePath: string, maxBytes = CONTENT_SCAN_MAX_BYTES): string | null {
  if (filePath.toLowerCase().endsWith(".zst")) return null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const readSize = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(readSize);
      const bytesRead = fs.readSync(fd, buf, 0, readSize, start);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isFuzzySubsequence(text: string, query: string): boolean {
  if (query.length < 3 || text.length > 240) return false;
  let qi = 0;
  for (let i = 0; i < text.length && qi < query.length; i += 1) {
    if (text[i] === query[qi]) qi += 1;
  }
  return qi === query.length;
}

export function scoreIndexedSession(
  session: IndexedSession,
  terms: readonly string[],
  meta: { hostName?: string; projectName?: string; workspaceName?: string },
  contentTail: string | null = null,
): { score: number; matchedFields: SearchMatchedField[]; snippet: string | null } | null {
  const previewText = typeof session.preview === "string" ? session.preview : "";
  const modelText = typeof session.model === "string" ? session.model : "";
  if (terms.length === 0) {
    return { score: 1, matchedFields: [], snippet: previewText ? previewText.slice(0, 110) : null };
  }
  const title = (session.title ?? "").toLowerCase();
  const tags = (session.tags ?? []).join(" ").toLowerCase();
  const project = (meta.projectName ?? "").toLowerCase();
  const workspace = (meta.workspaceName ?? session.cwd ?? "").toLowerCase();
  const preview = previewText.toLowerCase();
  const host = `${meta.hostName ?? ""} ${session.hostId ?? ""}`.toLowerCase();
  const model = modelText.toLowerCase();
  const id = `${session.id} ${session.nativeId ?? ""}`.toLowerCase();
  const content = (contentTail ?? "").toLowerCase();

  let score = 0;
  const matched = new Set<SearchMatchedField>();
  let snippet: string | null = null;

  for (const term of terms) {
    let hit = false;
    if (title === term) {
      score += 120;
      matched.add("title");
      hit = true;
    } else if (title.startsWith(term)) {
      score += 90;
      matched.add("title");
      hit = true;
    } else if (title.includes(term)) {
      score += 65;
      matched.add("title");
      hit = true;
    }
    if (tags.includes(term)) {
      score += 40;
      matched.add("tags");
      hit = true;
    }
    if (project.includes(term)) {
      score += 36;
      matched.add("project");
      hit = true;
    }
    if (workspace.includes(term)) {
      score += 30;
      matched.add("workspace");
      hit = true;
    }
    if (preview.includes(term)) {
      score += 24;
      matched.add("preview");
      if (!snippet && previewText) snippet = buildSnippetAround(previewText, term);
      hit = true;
    }
    if (host.includes(term)) {
      score += 16;
      matched.add("host");
      hit = true;
    }
    if (model.includes(term)) {
      score += 14;
      matched.add("model");
      hit = true;
    }
    if (id.includes(term)) {
      score += 12;
      matched.add("id");
      hit = true;
    }
    if (!hit && content && content.includes(term)) {
      score += 18;
      matched.add("content");
      if (!snippet && contentTail) snippet = buildSnippetAround(contentTail, term);
      hit = true;
    }
    if (!hit && isFuzzySubsequence(title, term)) {
      score += 10;
      matched.add("title");
      hit = true;
    }
    if (!hit) return null;
  }

  return {
    score,
    matchedFields: [...matched],
    snippet: snippet ?? (previewText ? previewText.slice(0, 110) : null),
  };
}

function locateLocalTranscriptPath(host: HostRow | undefined, session: IndexedSession): string | null {
  if (!host || host.config.kind !== "local") return null;
  if (session.provider === "codex") {
    return findLocalRolloutPath(host.config.codexHome, session.nativeId ?? session.id);
  }
  if (session.provider === "agy") {
    try {
      return resolveLocalAgyTranscriptFile(session.nativeId ?? session.id).filePath;
    } catch {
      return null;
    }
  }
  return null;
}

export async function searchSessionsDeep(
  userId: string,
  options: {
    hosts: HostRow[];
    workspaces: WorkspaceRow[];
    projectNamesById?: ReadonlyMap<string, string>;
    query: string;
    hostFilter?: string;
    projectFilter?: string;
    providerFilter?: ProviderId | null;
    statusFilter?: string;
    archiveFilter?: "0" | "1" | "all";
    includeContent?: boolean;
    limit?: number;
    fresh?: boolean;
    discover?: typeof discoverIndexedSessions;
  },
): Promise<{
  results: RankedSessionSearchResult[];
  total: number;
  scannedContent: number;
  warnings: SessionDiscoveryWarning[];
}> {
  const parsed = parseSessionSearchQuery(options.query);
  const hostById = new Map(options.hosts.map((h) => [h.id, h]));

  let targetHosts = options.hosts;
  if (options.hostFilter) {
    targetHosts = targetHosts.filter((h) => h.id === options.hostFilter);
  } else if (parsed.hostToken) {
    const tokenLower = parsed.hostToken.toLowerCase();
    targetHosts = targetHosts.filter(
      (h) => h.id.toLowerCase() === tokenLower || h.config.name.toLowerCase().includes(tokenLower),
    );
  }
  const providers = options.providerFilter
    ? [options.providerFilter]
    : parsed.providerToken
      ? [parsed.providerToken]
      : [...PROVIDER_IDS];
  const archiveFilter = parsed.archivedToken ?? options.archiveFilter ?? "0";
  const statusFilter = options.statusFilter || parsed.statusToken || "";
  const projectFilter = options.projectFilter || parsed.projectToken || "";

  const indexed = await (options.discover ?? discoverIndexedSessions)(userId, {
    providers,
    hosts: targetHosts,
    workspaces: options.workspaces,
    query: "",
    archiveFilter,
    statusFilter,
    projectFilter,
    ephemeralFilter: "exclude",
    limit: 500,
    fresh: options.fresh === true,
  });

  const results: RankedSessionSearchResult[] = [];
  const candidatesForContent: IndexedSession[] = [];
  const workspaceNameFor = (s: IndexedSession) => {
    const raw = s.cwd ?? "";
    const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
    return normalized.split("/").filter(Boolean).at(-1) ?? "";
  };

  for (const session of indexed.sessions) {
    if (parsed.unreadOnly && session.markedUnread !== true) continue;
    if (parsed.tags.length > 0) {
      const sTags = (session.tags ?? []).map((t) => t.toLowerCase());
      if (!parsed.tags.every((tag) => sTags.some((st) => st.includes(tag)))) continue;
    }
    const hostName = hostById.get(session.hostId ?? "")?.config.name ?? "";
    const projectId =
      typeof session.logicalProjectId === "string"
        ? session.logicalProjectId
        : typeof session.projectId === "string"
          ? session.projectId
          : "";
    const projectName = projectId ? options.projectNamesById?.get(projectId) ?? "" : "";
    const workspaceName = workspaceNameFor(session);
    const scored = scoreIndexedSession(session, parsed.terms, {
      hostName,
      projectName,
      workspaceName,
    });
    if (scored) {
      results.push({ session, ...scored });
    } else if (options.includeContent && parsed.terms.length > 0) {
      candidatesForContent.push(session);
    }
  }

  let scannedContent = 0;
  if (options.includeContent && parsed.terms.length > 0 && candidatesForContent.length > 0) {
    const deadline = Date.now() + CONTENT_SCAN_DEADLINE_MS;
    const sortedCandidates = candidatesForContent
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, CONTENT_SCAN_MAX_SESSIONS);
    for (const session of sortedCandidates) {
      if (Date.now() >= deadline) break;
      const host = hostById.get(session.hostId ?? "");
      const transcriptPath = locateLocalTranscriptPath(host, session);
      if (!transcriptPath) continue;
      const tail = readTailUtf8(transcriptPath);
      if (!tail) continue;
      scannedContent += 1;
      const hostName = host?.config.name ?? "";
      const projectId =
        typeof session.logicalProjectId === "string"
          ? session.logicalProjectId
          : typeof session.projectId === "string"
            ? session.projectId
            : "";
      const projectName = projectId ? options.projectNamesById?.get(projectId) ?? "" : "";
      const scored = scoreIndexedSession(
        session,
        parsed.terms,
        { hostName, projectName, workspaceName: workspaceNameFor(session) },
        tail,
      );
      if (scored) results.push({ session, ...scored });
    }
  }

  results.sort(
    (a, b) => b.score - a.score || (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0),
  );
  const limit = Math.min(Math.max(Number(options.limit ?? 80) || 80, 1), 200);
  return {
    results: results.slice(0, limit),
    total: results.length,
    scannedContent,
    warnings: indexed.warnings,
  };
}
