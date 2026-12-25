import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { listHosts, type HostConfig, type HostRow } from "../db.js";
import { HostDisabledError, isHostDisabled } from "../hostDisabled.js";
import { collectRecapWindow, type RecapCollectorDeps } from "../recap/collector.js";
import { stripRecapMarkers } from "../recap/markdown.js";
import { getRecapDocument, listRecapDocuments, type RecapDocumentRecord } from "../recap/store.js";
import { formatLocalDateKey, validateDateKey } from "../recap/timeWindow.js";
import { RecapDomainError } from "../recap/types.js";
import { createDefaultTranscriptReader } from "../sessions/transcriptReader.js";
import {
  TranscriptReaderError,
  type UnifiedSessionProvider,
} from "../sessions/transcriptReaderTypes.js";
import { MentionRequestError, type MentionTextItem } from "../mentions.js";
import { defaultMentionSnapshotStore } from "./store.js";
import {
  buildAggregateCitation,
  clipAggregateText,
  DEFAULT_CANDIDATE_LIMIT,
  formatRecapBody,
  hasSqliteTable,
  loadMicroSummaries,
  loadUserRecapSettingsSafe,
  MAX_AGGREGATE_CHARS,
  MAX_CANDIDATE_LIMIT,
  MAX_DATE_MEETINGS,
  MAX_DATE_SESSIONS,
  MAX_HOST_SESSIONS,
  MAX_HOST_SNIPPET_CHARS,
  MAX_HOST_SNIPPET_READS,
  parseRecapRef,
  RECENT_DATE_CANDIDATES,
  recapDocDisplayToken,
  resolveTimePrefs,
  scrubAggregateText,
  shiftDateKey,
  validateRefToken,
  YEARLY_KEY_RE,
  type AggregateMentionCandidate,
  type AggregateMentionCitation,
  type AggregateMentionKind,
  type AggregateMentionListResult,
  type AggregatePeriodKind,
  type AggregateResolverDeps,
  type ResolveAggregateMentionInput,
} from "./aggregateFormat.js";

export * from "./aggregateFormat.js";

const HOST_PROVIDERS: readonly UnifiedSessionProvider[] = ["codex", "claude-code", "agy", "paseo"];

function findOwnedHostOrThrow(
  userId: string,
  rawRef: string,
  getHosts: (userId: string) => HostRow[],
  checkDisabled: (config: HostConfig) => boolean,
): HostRow {
  const target = rawRef.replace(/^@?host:/i, "").trim();
  if (!target) throw new MentionRequestError("host ref is empty", 400, "validation_failed");
  const owned = getHosts(userId);
  const byId = owned.find((h) => h.id === target);
  if (byId) {
    if (checkDisabled(byId.config)) throw new HostDisabledError();
    return byId;
  }
  const needle = target.toLowerCase();
  const byName = owned.filter((h) => String(h.config.name ?? "").trim().toLowerCase() === needle);
  if (byName.length > 1) {
    throw new MentionRequestError("multiple hosts match this name; use host id", 409, "conflict");
  }
  const host = byName[0];
  if (!host) throw new MentionRequestError("host not found", 404, "not_found");
  if (checkDisabled(host.config)) throw new HostDisabledError();
  return host;
}

async function resolveHostAggregate(
  userId: string,
  rawRef: string,
  deps: Required<Pick<AggregateResolverDeps, "database" | "reader" | "listHosts" | "isHostDisabled" | "maxChars" | "now">>,
): Promise<AggregateMentionCitation> {
  const host = findOwnedHostOrThrow(userId, rawRef, deps.listHosts, deps.isHostDisabled);
  const hostName = host.config.name || host.id;
  const microEntries = loadMicroSummaries(userId, deps.database, host.id);
  const coveredKeys = new Set(microEntries.map((e) => e.record.identityKey));
  const sections: string[] = [];
  const items: MentionTextItem[] = [];
  let truncated = microEntries.length > MAX_HOST_SESSIONS;
  let snippetReads = 0;

  for (const entry of microEntries.slice(0, MAX_HOST_SESSIONS)) {
    const rec = entry.record;
    const block = [
      `- [${scrubAggregateText(rec.provider, 32)}] ${scrubAggregateText(rec.title || rec.sessionId, 160)} (${entry.periodKey || "cached"}): ${scrubAggregateText(rec.summary, MAX_HOST_SNIPPET_CHARS)}`,
      ...(rec.keyActions.length ? [`  Actions: ${rec.keyActions.slice(0, 4).map((a) => scrubAggregateText(a, 140)).join("; ")}`] : []),
      ...(rec.openLoops.length ? [`  Open: ${rec.openLoops.slice(0, 3).map((o) => scrubAggregateText(o, 140)).join("; ")}`] : []),
    ].join("\n");
    sections.push(block);
    items.push({ turnId: rec.identityKey, itemId: `micro-${items.length}`, type: "agentMessage", text: block });
  }

  const warnings: string[] = [];
  let latestUpdated: number | null = microEntries[0]?.updatedAt ?? null;
  if (sections.length < MAX_HOST_SESSIONS) {
    try {
      const listed = await deps.reader.listSessions(userId, {
        hostId: host.id,
        limit: MAX_HOST_SESSIONS + 4,
        providers: HOST_PROVIDERS,
        includePaseo: true,
        includeDirectModel: false,
      });
      for (const w of listed.warnings.slice(0, 3)) warnings.push(scrubAggregateText(w, 180));
      for (const session of listed.sessions) {
        const key = `${session.provider}:${session.hostId}:${session.nativeId}`;
        if (coveredKeys.has(key)) continue;
        if (sections.length >= MAX_HOST_SESSIONS) { truncated = true; break; }
        coveredKeys.add(key);
        if (session.updatedAt && (!latestUpdated || session.updatedAt > latestUpdated)) latestUpdated = session.updatedAt;
        let snippet = session.preview ? scrubAggregateText(session.preview, MAX_HOST_SNIPPET_CHARS) : "";
        if (!snippet && snippetReads < MAX_HOST_SNIPPET_READS) {
          snippetReads += 1;
          try {
            const read = await deps.reader.readSession(userId, {
              hostId: host.id, sessionId: session.id, provider: session.provider, turns: 2, redact: true, maxTextChars: MAX_HOST_SNIPPET_CHARS,
            });
            snippet = read.turns
              .flatMap((t) => t.items)
              .filter((it) => (it.type === "userMessage" || it.type === "agentMessage") && it.text?.trim())
              .slice(-2)
              .map((it) => `${it.type === "userMessage" ? "User" : "Assistant"}: ${scrubAggregateText(it.text, MAX_HOST_SNIPPET_CHARS)}`)
              .join(" / ");
          } catch { /* keep compact session metadata */ }
        }
        const stamp = session.updatedAt ? new Date(session.updatedAt).toISOString().slice(0, 16) : "unknown";
        const line = `- [${scrubAggregateText(session.provider, 32)}] ${scrubAggregateText(session.title || session.nativeId, 160)} (${stamp})${snippet ? `: ${snippet}` : ""}`;
        sections.push(line);
        items.push({ turnId: key, itemId: `sess-${items.length}`, type: "agentMessage", text: line });
      }
    } catch (error) {
      if (error instanceof HostDisabledError || (error instanceof TranscriptReaderError && error.code === "host_disabled")) {
        throw new HostDisabledError();
      }
      warnings.push(scrubAggregateText(error instanceof Error ? error.message : "host discovery unavailable", 180));
    }
  }

  const lines = [
    `# Host Activity Summary: ${scrubAggregateText(hostName, 120)}`,
    `Host ID: ${scrubAggregateText(host.id, 120)} | Kind: ${scrubAggregateText(host.config.kind, 32)} | Items: ${sections.length}`,
    "",
    sections.length > 0 ? sections.join("\n") : "No recent sessions or micro-summaries recorded for this host.",
    ...(warnings.length > 0 ? ["", `Warnings: ${warnings.join("; ")}`] : []),
  ];
  const clipped = clipAggregateText(lines.join("\n"), deps.maxChars);
  const tokenName = /\s/.test(hostName) ? host.id : hostName;
  return buildAggregateCitation({
    nowMs: deps.now(), hostId: host.id, hostName,
    nativeId: `aggregate:host:${host.id}`, identityKey: `aggregate:v1:host:${host.id}`,
    href: `/api/hosts/${encodeURIComponent(host.id)}/sessions`,
    title: `@host:${hostName}`, preview: sections[0]?.slice(2, 180) ?? "No recent sessions",
    updatedAt: latestUpdated, text: clipped.text, truncated: truncated || clipped.truncated, items,
    aggregate: { kind: "host", ref: host.id, token: `@host:${tokenName}`, label: `@host:${hostName}`, sourceKind: "host_sessions", sourceCount: sections.length },
  });
}

async function resolveDateAggregate(
  userId: string,
  rawRef: string,
  input: ResolveAggregateMentionInput,
  deps: Required<Pick<AggregateResolverDeps, "database" | "reader" | "listHosts" | "isHostDisabled" | "maxChars" | "now">> & { collectorDeps?: RecapCollectorDeps },
): Promise<AggregateMentionCitation> {
  const cleaned = rawRef.replace(/^@?date:/i, "").replace(/^@/, "").trim();
  const settings = loadUserRecapSettingsSafe(userId, deps.database);
  const { timeZone, cutoverHour } = resolveTimePrefs(settings, input);
  const isToday = cleaned.toLowerCase() === "today";
  let dateKey: string;
  try {
    dateKey = isToday ? formatLocalDateKey(deps.now(), timeZone, cutoverHour) : validateDateKey(cleaned);
  } catch (error) {
    if (error instanceof RecapDomainError) throw new MentionRequestError(error.message, 400, "validation_failed");
    throw error;
  }

  const label = isToday ? `@today (${dateKey})` : `@date:${dateKey}`;
  const token = isToday ? "@today" : `@date:${dateKey}`;
  if (hasSqliteTable(deps.database, "recap_documents")) {
    const saved = getRecapDocument(userId, "daily", dateKey, deps.database);
    if (saved && saved.userId === userId && (saved.generatedMarkdown.trim() || saved.notesMarkdown.trim())) {
      const formatted = formatRecapBody(saved, deps.maxChars);
      return buildAggregateCitation({
        nowMs: deps.now(), hostId: "recap", hostName: token,
        nativeId: `aggregate:date:${dateKey}`, identityKey: `aggregate:v1:date:${dateKey}`,
        href: `/api/recap/documents/daily/${encodeURIComponent(dateKey)}`,
        title: label, preview: scrubAggregateText(stripRecapMarkers(saved.generatedMarkdown), 180) || null,
        updatedAt: saved.updatedAt, text: formatted.text, truncated: formatted.truncated, items: formatted.items,
        aggregate: { kind: "date", ref: dateKey, token, label, periodKind: "daily", periodKey: dateKey, timeZone: saved.timeZone, cutoverHour: saved.cutoverHour, sourceKind: "saved_recap" },
      });
    }
  }

  const preview = await collectRecapWindow(userId, dateKey, { ...settings.scope, excludeRecapSelf: true }, timeZone, cutoverHour, {
    database: deps.database, reader: deps.reader, listHosts: deps.listHosts, isHostDisabled: deps.isHostDisabled,
    maxSessionsPerHost: 20, maxTurnsPerSession: 4, maxMeetings: 20, ...deps.collectorDeps,
  });
  const microMap = new Map(loadMicroSummaries(userId, deps.database).map((e) => [e.record.identityKey, e.record]));
  const sessionLines: string[] = [];
  const items: MentionTextItem[] = [];
  let truncated = preview.sessions.length > MAX_DATE_SESSIONS || preview.meetings.length > MAX_DATE_MEETINGS;

  for (const session of preview.sessions.slice(0, MAX_DATE_SESSIONS)) {
    const cached = microMap.get(session.identityKey);
    const snippet = cached
      ? scrubAggregateText(cached.summary, MAX_HOST_SNIPPET_CHARS)
      : scrubAggregateText(
          session.turns.flatMap((t) => t.items)
            .filter((it) => (it.type === "userMessage" || it.type === "agentMessage") && it.text?.trim())
            .slice(-2)
            .map((it) => `${it.type === "userMessage" ? "User" : "Assistant"}: ${it.text}`)
            .join(" / ") || session.preview || "",
          MAX_HOST_SNIPPET_CHARS,
        );
    const line = `- [${scrubAggregateText(session.provider, 32)} @ ${scrubAggregateText(session.hostName, 60)}] ${scrubAggregateText(session.title, 160)}${session.timestampApproximate ? " ~approx" : ""}${snippet ? `: ${snippet}` : ""}`;
    sessionLines.push(line);
    items.push({ turnId: session.identityKey, itemId: `date-s-${items.length}`, type: "agentMessage", text: line });
  }
  const meetingLines = preview.meetings.slice(0, MAX_DATE_MEETINGS).map((m) => {
    const body = scrubAggregateText(m.summaryText || m.transcriptExcerpt || "", 360);
    return `- [meeting] ${scrubAggregateText(m.title, 160)}${body ? `: ${body}` : ""}`;
  });
  const hostSummary = preview.hostCoverage.map((h) => `${scrubAggregateText(h.hostName, 60)} (${h.status}, ${h.sessionCount})`).join(", ");
  const lines = [
    `# Activity Digest: ${dateKey}`,
    `Window: ${preview.window.windowStartIso} to ${preview.window.windowEndIso} (${timeZone}, cutover ${cutoverHour}:00)`,
    `Sessions: ${preview.breakdown.totalSessions} | Meetings: ${preview.breakdown.meetings}${preview.breakdown.approximateCount ? ` | Approximate: ${preview.breakdown.approximateCount}` : ""}`,
    ...(hostSummary ? [`Hosts: ${hostSummary}`] : []),
    "",
    sessionLines.length > 0 ? "## Sessions\n" + sessionLines.join("\n") : "No sessions matched this date window.",
    ...(meetingLines.length > 0 ? ["", "## Meetings", meetingLines.join("\n")] : []),
    ...(preview.warnings.length > 0 ? ["", `Warnings: ${preview.warnings.slice(0, 4).map((w) => scrubAggregateText(w, 160)).join("; ")}`] : []),
  ];
  const clipped = clipAggregateText(lines.join("\n"), deps.maxChars);
  truncated = truncated || clipped.truncated;

  return buildAggregateCitation({
    nowMs: deps.now(), hostId: "recap", hostName: token,
    nativeId: `aggregate:date:${dateKey}`, identityKey: `aggregate:v1:date:${dateKey}`,
    href: `/api/recap/collect/preview?dateKey=${encodeURIComponent(dateKey)}`,
    title: label, preview: sessionLines[0]?.slice(2, 180) ?? `${preview.breakdown.totalItems} items`,
    updatedAt: preview.sessions[0]?.updatedAt ?? deps.now(), text: clipped.text, truncated,
    items: items.length > 0 ? items : [{ turnId: `date:${dateKey}`, itemId: "digest", type: "agentMessage", text: clipped.text }],
    aggregate: {
      kind: "date", ref: dateKey, token, label, periodKind: "daily", periodKey: dateKey,
      timeZone, cutoverHour, sourceKind: "collected_window", sourceCount: preview.breakdown.totalItems,
      approximate: preview.breakdown.approximateCount > 0,
    },
  });
}

function resolveRecapAggregate(
  userId: string,
  rawRef: string,
  deps: Required<Pick<AggregateResolverDeps, "database" | "maxChars" | "now">>,
): AggregateMentionCitation {
  const parsed = parseRecapRef(rawRef);
  if (!hasSqliteTable(deps.database, "recap_documents")) {
    throw new MentionRequestError("recap document was not found", 404, "not_found");
  }
  let found: RecapDocumentRecord | null = null;
  for (const kind of parsed.searchKinds) {
    const candidate = getRecapDocument(userId, kind, parsed.periodKey, deps.database);
    if (candidate && candidate.userId === userId) { found = candidate; break; }
  }
  if (!found) throw new MentionRequestError("recap document was not found", 404, "not_found");
  const effectiveKind: AggregatePeriodKind =
    parsed.explicitKind === "yearly" && found.periodKind === "custom" ? "yearly" : found.periodKind;
  const formatted = formatRecapBody(found, deps.maxChars);
  const displayToken = parsed.explicitKind ? parsed.canonicalToken : recapDocDisplayToken(found);
  return buildAggregateCitation({
    nowMs: deps.now(), hostId: "recap", hostName: displayToken,
    nativeId: `aggregate:recap:${effectiveKind}:${found.periodKey}`,
    identityKey: `aggregate:v1:recap:${effectiveKind}:${found.periodKey}`,
    href: `/api/recap/documents/${encodeURIComponent(found.periodKind)}/${encodeURIComponent(found.periodKey)}`,
    title: displayToken, preview: scrubAggregateText(stripRecapMarkers(found.generatedMarkdown), 180) || null,
    updatedAt: found.updatedAt, text: formatted.text, truncated: formatted.truncated, items: formatted.items,
    aggregate: { kind: "recap", ref: `${effectiveKind}:${found.periodKey}`, token: displayToken, label: displayToken, periodKind: effectiveKind, periodKey: found.periodKey, timeZone: found.timeZone, cutoverHour: found.cutoverHour, sourceKind: "saved_recap" },
  });
}

/** Resolve an aggregate `@host`, `@today`/`@date`, or `@recap` mention into a persisted read-only snapshot. */
export async function resolveAggregateMention(
  userId: string,
  input: ResolveAggregateMentionInput,
  deps: AggregateResolverDeps = {},
): Promise<AggregateMentionCitation> {
  if (!input || (input.kind !== "host" && input.kind !== "date" && input.kind !== "recap")) {
    throw new MentionRequestError("aggregate mention kind is invalid", 400, "validation_failed");
  }
  const ref = validateRefToken(input.ref, input.kind);
  const database = deps.database ?? coreDb;
  const store = deps.store ?? defaultMentionSnapshotStore();
  const resolvedDeps = {
    database,
    reader: deps.reader ?? createDefaultTranscriptReader({ database }),
    listHosts: deps.listHosts ?? listHosts,
    isHostDisabled: deps.isHostDisabled ?? isHostDisabled,
    maxChars: Math.max(512, Math.min(deps.maxChars ?? MAX_AGGREGATE_CHARS, MAX_AGGREGATE_CHARS)),
    now: deps.now ?? (() => Date.now()),
  };
  const citation =
    input.kind === "host"
      ? await resolveHostAggregate(userId, ref, resolvedDeps)
      : input.kind === "date"
        ? await resolveDateAggregate(userId, ref, input, { ...resolvedDeps, collectorDeps: deps.collectorDeps })
        : resolveRecapAggregate(userId, ref, resolvedDeps);
  store.remember(userId, citation);
  return citation;
}

/** List user-scoped searchable aggregate mention candidates (enabled hosts, dates, saved recaps). */
export function listAggregateMentionCandidates(
  userId: string,
  query = "",
  options: {
    kind?: AggregateMentionKind;
    limit?: number;
    database?: DatabaseSync;
    listHosts?: (userId: string) => HostRow[];
    isHostDisabled?: (config: HostConfig) => boolean;
    now?: () => number;
  } = {},
): AggregateMentionListResult {
  const database = options.database ?? coreDb;
  const getHosts = options.listHosts ?? listHosts;
  const checkDisabled = options.isHostDisabled ?? isHostDisabled;
  const nowMs = (options.now ?? (() => Date.now()))();
  const settings = loadUserRecapSettingsSafe(userId, database);
  const { timeZone, cutoverHour } = settings;
  const todayDateKey = formatLocalDateKey(nowMs, timeZone, cutoverHour);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_CANDIDATE_LIMIT), 1), MAX_CANDIDATE_LIMIT);
  const needle = query.trim().toLowerCase();
  const prefixMatch = /^@?(host|date|recap|today):?(.*)$/i.exec(needle);
  const subNeedle = prefixMatch ? (prefixMatch[2] ?? "").trim() : needle;
  const matches = (kind: AggregateMentionKind, fields: string[]) => {
    if (options.kind && options.kind !== kind) return false;
    if (!needle) return true;
    const hay = fields.join(" ").toLowerCase();
    if (hay.includes(needle)) return true;
    if (prefixMatch) {
      const pKind = prefixMatch[1]!.toLowerCase();
      if (pKind === "today") return kind === "date" && hay.includes("today");
      if (pKind === kind) return !subNeedle || hay.includes(subNeedle);
    }
    return false;
  };

  const candidates: AggregateMentionCandidate[] = [];
  const savedDocs = hasSqliteTable(database, "recap_documents") ? listRecapDocuments(userId, { limit: 40 }, database) : [];
  const savedDailyKeys = new Set(savedDocs.filter((d) => d.periodKind === "daily").map((d) => d.periodKey));

  for (const host of getHosts(userId)) {
    if (checkDisabled(host.config)) continue;
    const hostName = scrubAggregateText(host.config.name || host.id, 120);
    const label = `@host:${hostName}`;
    if (!matches("host", [label, host.id, hostName, host.config.kind, "host"])) continue;
    candidates.push({ key: `agg:host:${host.id}`, kind: "host", ref: host.id, token: `@host:${/\s/.test(hostName) ? host.id : hostName}`, label, detail: host.config.kind, hostId: host.id, hostName, updatedAt: null });
  }
  if (matches("date", ["@today", "today", todayDateKey, "date"])) {
    candidates.push({ key: "agg:date:today", kind: "date", ref: "today", token: "@today", label: "@today", detail: `${todayDateKey} · ${timeZone}`, periodKind: "daily", periodKey: todayDateKey, hasSavedRecap: savedDailyKeys.has(todayDateKey), timeZone, updatedAt: nowMs });
  }
  for (let i = 1; i <= RECENT_DATE_CANDIDATES; i += 1) {
    const dk = shiftDateKey(todayDateKey, -i);
    if (!matches("date", [`@date:${dk}`, dk, "date"])) continue;
    candidates.push({ key: `agg:date:${dk}`, kind: "date", ref: dk, token: `@date:${dk}`, label: `@date:${dk}`, detail: `${dk} · ${timeZone}`, periodKind: "daily", periodKey: dk, hasSavedRecap: savedDailyKeys.has(dk), timeZone, updatedAt: Date.parse(`${dk}T00:00:00Z`) });
  }
  for (const doc of savedDocs) {
    const effectiveKind: AggregatePeriodKind = doc.periodKind === "custom" && YEARLY_KEY_RE.test(doc.periodKey) ? "yearly" : doc.periodKind;
    const token = recapDocDisplayToken(doc);
    if (!matches("recap", [token, doc.periodKey, doc.periodKind, effectiveKind, "recap", doc.status])) continue;
    candidates.push({ key: `agg:recap:${effectiveKind}:${doc.periodKey}`, kind: "recap", ref: `${effectiveKind}:${doc.periodKey}`, token, label: token, detail: `${effectiveKind} · ${doc.status} · #${doc.revision}`, periodKind: effectiveKind, periodKey: doc.periodKey, status: doc.status, revision: doc.revision, timeZone: doc.timeZone, updatedAt: doc.updatedAt });
  }
  return { candidates: candidates.slice(0, limit), timeZone, cutoverHour, todayDateKey };
}
