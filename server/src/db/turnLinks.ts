import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProviderId } from "../contracts.js";
import { db } from "./core.js";

export interface TurnLinkRecord {
  id: string;
  groupId: string;
  seq: number;
  userId: string;
  hostId: string;
  provider: ProviderId;
  sessionId: string;
  cwd: string | null;
  title: string | null;
  handoffSummary: string | null;
  createdAt: number;
}

export interface TurnLinkGroupResult {
  groupId: string | null;
  links: TurnLinkRecord[];
}

export interface TurnLinkSeed {
  provider: ProviderId;
  sessionId: string;
  cwd?: string | null;
  title?: string | null;
  handoffSummary?: string | null;
  createdAt?: number;
}

export interface AppendTurnLinkInput {
  userId: string;
  hostId: string;
  provider: ProviderId;
  sessionId: string;
  groupId?: string | null;
  source?: TurnLinkSeed | null;
  cwd?: string | null;
  title?: string | null;
  handoffSummary?: string | null;
  createdAt?: number;
}

export interface AppendTurnLinkResult {
  groupId: string;
  link: TurnLinkRecord;
  links: TurnLinkRecord[];
}

const VALID_PROVIDERS = new Set<ProviderId>(["codex", "agy", "claude-code"]);

export function isHandoffProvider(value: unknown): value is ProviderId {
  return typeof value === "string" && VALID_PROVIDERS.has(value as ProviderId);
}

export function ensureTurnLinksSchema(database: DatabaseSync = db): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turn_links (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      user_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('codex', 'agy', 'claude-code')),
      session_id TEXT NOT NULL,
      cwd TEXT,
      title TEXT,
      handoff_summary TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_links_group
      ON conversation_turn_links(user_id, group_id, seq, created_at);
    CREATE INDEX IF NOT EXISTS idx_turn_links_member
      ON conversation_turn_links(user_id, host_id, session_id, created_at);
  `);
}

function hydrateTurnLink(raw: Record<string, unknown>): TurnLinkRecord {
  return {
    id: String(raw.id),
    groupId: String(raw.group_id),
    seq: Number(raw.seq),
    userId: String(raw.user_id),
    hostId: String(raw.host_id),
    provider: String(raw.provider) as ProviderId,
    sessionId: String(raw.session_id),
    cwd: raw.cwd == null ? null : String(raw.cwd),
    title: raw.title == null ? null : String(raw.title),
    handoffSummary: raw.handoff_summary == null ? null : String(raw.handoff_summary),
    createdAt: Number(raw.created_at),
  };
}

function clipOpt(value: string | null | undefined, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function listTurnLinksByGroup(
  userId: string,
  groupId: string,
  database: DatabaseSync = db,
): TurnLinkRecord[] {
  ensureTurnLinksSchema(database);
  const rows = database
    .prepare(
      `SELECT id, group_id, seq, user_id, host_id, provider, session_id, cwd, title, handoff_summary, created_at
       FROM conversation_turn_links
       WHERE user_id = ? AND group_id = ?
       ORDER BY seq ASC, created_at ASC`,
    )
    .all(userId, groupId) as Record<string, unknown>[];
  return rows.map(hydrateTurnLink);
}

export function listTurnLinkGroup(
  userId: string,
  hostId: string,
  sessionId: string,
  database: DatabaseSync = db,
): TurnLinkGroupResult {
  ensureTurnLinksSchema(database);
  const hit = database
    .prepare(
      `SELECT group_id FROM conversation_turn_links
       WHERE user_id = ? AND host_id = ? AND session_id = ?
       ORDER BY created_at DESC, seq DESC LIMIT 1`,
    )
    .get(userId, hostId, sessionId) as Record<string, unknown> | undefined;
  if (!hit?.group_id) return { groupId: null, links: [] };
  const groupId = String(hit.group_id);
  return { groupId, links: listTurnLinksByGroup(userId, groupId, database) };
}

function insertLinkRow(database: DatabaseSync, row: Omit<TurnLinkRecord, "id">): TurnLinkRecord {
  const id = `tlr-${crypto.randomUUID()}`;
  database
    .prepare(
      `INSERT INTO conversation_turn_links
       (id, group_id, seq, user_id, host_id, provider, session_id, cwd, title, handoff_summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, row.groupId, row.seq, row.userId, row.hostId, row.provider,
      row.sessionId, row.cwd, row.title, row.handoffSummary, row.createdAt,
    );
  return { id, ...row };
}

export function appendTurnLink(
  input: AppendTurnLinkInput,
  database: DatabaseSync = db,
): AppendTurnLinkResult {
  ensureTurnLinksSchema(database);
  if (!isHandoffProvider(input.provider)) {
    throw new Error(`unsupported turn link provider: ${String(input.provider)}`);
  }

  let groupId = input.groupId?.trim() || "";
  if (!groupId && input.source?.sessionId) {
    groupId = listTurnLinkGroup(input.userId, input.hostId, input.source.sessionId, database).groupId ?? "";
  }
  if (!groupId && !input.source?.sessionId) {
    groupId = listTurnLinkGroup(input.userId, input.hostId, input.sessionId, database).groupId ?? "";
  }
  if (!groupId) groupId = `tlg-${crypto.randomUUID()}`;

  let currentLinks = listTurnLinksByGroup(input.userId, groupId, database);
  const now = input.createdAt ?? Date.now();

  if (
    currentLinks.length === 0 &&
    input.source?.sessionId &&
    input.source.sessionId !== input.sessionId &&
    isHandoffProvider(input.source.provider)
  ) {
    currentLinks = [
      insertLinkRow(database, {
        groupId,
        seq: 1,
        userId: input.userId,
        hostId: input.hostId,
        provider: input.source.provider,
        sessionId: input.source.sessionId,
        cwd: clipOpt(input.source.cwd ?? input.cwd, 1024),
        title: clipOpt(input.source.title, 200),
        handoffSummary: clipOpt(input.source.handoffSummary, 400),
        createdAt: input.source.createdAt ?? Math.max(0, now - 1),
      }),
    ];
  }

  const last = currentLinks.at(-1);
  if (last && last.hostId === input.hostId && last.sessionId === input.sessionId) {
    database
      .prepare(`UPDATE conversation_turn_links SET cwd = ?, title = ?, handoff_summary = ? WHERE id = ? AND user_id = ?`)
      .run(
        clipOpt(input.cwd, 1024) ?? last.cwd,
        clipOpt(input.title, 200) ?? last.title,
        clipOpt(input.handoffSummary, 400) ?? last.handoffSummary,
        last.id,
        input.userId,
      );
    const updatedLinks = listTurnLinksByGroup(input.userId, groupId, database);
    return { groupId, link: updatedLinks.find((item) => item.id === last.id) ?? last, links: updatedLinks };
  }

  const link = insertLinkRow(database, {
    groupId,
    seq: (last?.seq ?? 0) + 1,
    userId: input.userId,
    hostId: input.hostId,
    provider: input.provider,
    sessionId: input.sessionId,
    cwd: clipOpt(input.cwd, 1024),
    title: clipOpt(input.title, 200),
    handoffSummary: clipOpt(input.handoffSummary, 400),
    createdAt: now,
  });
  return { groupId, link, links: [...currentLinks, link] };
}

export function listTurnLinkGroupsForUser(
  userId: string,
  database: DatabaseSync = db,
): Map<string, { groupId: string; providers: ProviderId[] }> {
  ensureTurnLinksSchema(database);
  const rows = database
    .prepare(
      `SELECT group_id, host_id, provider, session_id
       FROM conversation_turn_links
       WHERE user_id = ?
       ORDER BY seq ASC, created_at ASC`,
    )
    .all(userId) as Array<{ group_id: string; host_id: string; provider: string; session_id: string }>;
  const providersByGroup = new Map<string, ProviderId[]>();
  const latestGroupByMember = new Map<string, string>();
  for (const row of rows) {
    if (!isHandoffProvider(row.provider)) continue;
    const list = providersByGroup.get(row.group_id) ?? [];
    if (!list.includes(row.provider)) list.push(row.provider);
    providersByGroup.set(row.group_id, list);
    latestGroupByMember.set(`${row.host_id}\u0000${row.session_id}`, row.group_id);
  }
  const result = new Map<string, { groupId: string; providers: ProviderId[] }>();
  for (const [memberKey, groupId] of latestGroupByMember) {
    result.set(memberKey, { groupId, providers: providersByGroup.get(groupId) ?? [] });
  }
  return result;
}

export function findReusableProviderLink(
  links: readonly TurnLinkRecord[],
  hostId: string,
  targetProvider: ProviderId,
  cwd?: string | null,
  expectedGroupId?: string | null,
): TurnLinkRecord | null {
  const norm = (value: string) => {
    const collapsed = value.trim().replace(/[\\/]+/g, "/");
    const stripped = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
    return stripped.toLowerCase();
  };
  const normalizedCwd = cwd ? norm(cwd) : null;
  for (let i = links.length - 1; i >= 0; i -= 1) {
    const entry = links[i]!;
    if (expectedGroupId && entry.groupId !== expectedGroupId) continue;
    if (entry.hostId !== hostId || entry.provider !== targetProvider) continue;
    if (normalizedCwd && entry.cwd && norm(entry.cwd) !== normalizedCwd) continue;
    return entry;
  }
  return null;
}
