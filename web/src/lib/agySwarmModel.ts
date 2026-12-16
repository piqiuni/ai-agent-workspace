import type {
  AgySwarmBoardMessage,
  AgySwarmMember,
  AgySwarmMemberState,
  AgySwarmPlan,
  AgySwarmSnapshot,
  AgySwarmSummary,
  AgySwarmUpdateEvent,
  Item,
  SessionStatus,
  SessionSummary,
} from './api';
import { asRecord, clampText, readNumber, readString, serializeUnknown } from './format';

export interface SwarmCounts {
  activeCount: number;
  waitingCount: number;
  doneCount: number;
  stoppedCount: number;
  killedCount: number;
  totalMembers: number;
  boardHeadSeq: number;
  planDone: number;
  planTotal: number;
  planPercent: number;
  hasActiveWorkers: boolean;
}

export type SwarmLifecycle = 'live' | 'ended' | 'unknown';

export interface SwarmBannerState {
  visible: boolean;
  lifecycle: SwarmLifecycle;
  silentWait: boolean;
  title: string | null;
  activeCount: number;
  waitingCount: number;
  totalMembers: number;
  boardHeadSeq: number;
  planDone: number;
  planTotal: number;
  workingMembers: string[];
}

export type BoardMessageTokenKind = 'text' | 'mention' | 'done' | 'stall' | 'seq';
export interface BoardMessageToken { kind: BoardMessageTokenKind; value: string; }
export type SwarmBoardTagFilter = 'all' | 'done' | 'stall' | 'brief';
export interface SwarmBoardFilter { agent?: string; query?: string; tag?: SwarmBoardTagFilter; }
export type SwarmToolName = 'swarm' | 'post_message' | 'read_board' | 'swarm_wait' | 'invoke_subagent';

export interface SwarmToolSummaryInfo {
  toolName: SwarmToolName;
  action: string | null;
  target: string | null;
  preview: string | null;
  sinceSeq: number | null;
  statusTone: 'ok' | 'bad' | 'warn' | 'idle';
  statusLabel: string | null;
  isWait: boolean;
  argumentsBody: string;
  outputBody: string;
}

const MAX_CLIENT_BOARD_MESSAGES = 250;
const MEMBER_STATE_PRIORITY: Record<AgySwarmMemberState, number> = {
  working: 0, waiting: 1, stopped: 2, unknown: 3, killed: 4,
};
const SWARM_TOOL_SET = new Set<SwarmToolName>([
  'swarm', 'post_message', 'read_board', 'swarm_wait', 'invoke_subagent',
]);
const TOKEN_RE = /(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}|\[done\]|\[stall\]|#\d{1,6})/gi;

/**
 * One session-status projection for every Swarm surface. Only a running or
 * waiting session may claim live workers; idle/error sessions keep their
 * snapshot but never revive live counts or badges.
 */
export function deriveSwarmLifecycle(sessionStatus?: SessionStatus | null): SwarmLifecycle {
  if (sessionStatus === 'running' || sessionStatus === 'waiting') return 'live';
  if (sessionStatus === 'idle' || sessionStatus === 'error') return 'ended';
  return 'unknown';
}

export function swarmLiveActiveCount(
  summary: AgySwarmSummary | null | undefined,
  sessionStatus?: SessionStatus | null,
): number {
  return liveSwarmCount(summary?.activeCount ?? 0, sessionStatus);
}

export function liveSwarmCount(
  count: number,
  sessionStatus?: SessionStatus | null,
): number {
  return deriveSwarmLifecycle(sessionStatus) === 'live' ? Math.max(0, count) : 0;
}

export function isAgySession(
  sessionId: string | null | undefined,
  session?: SessionSummary | null,
): boolean {
  return Boolean(sessionId?.startsWith('agy:') || session?.provider === 'agy');
}

export function extractAgyConversationId(
  sessionId: string | null | undefined,
  session?: SessionSummary | null,
): string | null {
  if (sessionId?.startsWith('agy:')) return sessionId.slice(4).trim() || null;
  if (session?.provider === 'agy') {
    const raw = (session.conversationId ?? session.nativeId ?? session.id ?? '').trim();
    return (raw.startsWith('agy:') ? raw.slice(4) : raw) || null;
  }
  return null;
}

function isSwarmSummary(value: unknown): value is AgySwarmSummary {
  const record = asRecord(value);
  return Boolean(
    record &&
      record.hasSwarm === true &&
      typeof record.activeCount === 'number' &&
      typeof record.waitingCount === 'number' &&
      typeof record.totalMembers === 'number' &&
      typeof record.boardHeadSeq === 'number',
  );
}

/** Safely parses an SSE `swarm_update` event payload into a typed contract. */
export function readAgySwarmUpdateEvent(data: unknown): AgySwarmUpdateEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  const conversationId = readString(record, 'conversationId');
  const revision = readString(record, 'revision');
  const updatedAt = readNumber(record, 'updatedAt');
  if (!conversationId || !revision || updatedAt === null || !isSwarmSummary(record.summary)) {
    return null;
  }
  const members = Array.isArray(record.members) ? (record.members as AgySwarmMember[]) : undefined;
  const plan =
    record.plan === null
      ? null
      : record.plan !== undefined && asRecord(record.plan)
        ? (record.plan as unknown as AgySwarmPlan)
        : undefined;
  const boardDelta = Array.isArray(record.boardDelta)
    ? (record.boardDelta as AgySwarmBoardMessage[])
    : undefined;
  return {
    conversationId,
    revision,
    summary: record.summary,
    members,
    plan,
    boardDelta,
    truncated: record.truncated === true,
    updatedAt,
  };
}

function mergeBoardLists(
  existing: readonly AgySwarmBoardMessage[],
  incoming: readonly AgySwarmBoardMessage[],
): AgySwarmBoardMessage[] {
  if (incoming.length === 0) return existing.slice();
  const bySeq = new Map<number, AgySwarmBoardMessage>();
  for (const msg of existing) bySeq.set(msg.seq, msg);
  for (const msg of incoming) bySeq.set(msg.seq, msg);
  const sorted = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
  return sorted.length > MAX_CLIENT_BOARD_MESSAGES
    ? sorted.slice(sorted.length - MAX_CLIENT_BOARD_MESSAGES)
    : sorted;
}

/** Incrementally applies an SSE `swarm_update` event onto the current snapshot. */
export function applyAgySwarmUpdate(
  current: AgySwarmSnapshot | null,
  event: AgySwarmUpdateEvent,
): AgySwarmSnapshot {
  const same =
    current !== null && current.conversationId.toLowerCase() === event.conversationId.toLowerCase();
  const messages = mergeBoardLists(same ? current.board.messages : [], event.boardDelta ?? []);
  const headSeq = Math.max(
    event.summary.boardHeadSeq,
    same ? current.board.headSeq : 0,
    messages.at(-1)?.seq ?? 0,
  );
  const firstSeq = messages[0]?.seq ?? 0;
  const nextMembers = event.members ?? (same ? current.members : []);
  const syncedSummary = { ...event.summary, boardHeadSeq: headSeq };
  if (event.members && event.members.length > 0) {
    syncedSummary.activeCount = event.members.filter((m) => m.state === 'working').length;
    syncedSummary.waitingCount = event.members.filter((m) => m.state === 'waiting').length;
    syncedSummary.stoppedCount = event.members.filter((m) => m.state === 'stopped').length;
    syncedSummary.killedCount = event.members.filter((m) => m.state === 'killed').length;
    syncedSummary.totalMembers = event.members.length;
  }
  return {
    conversationId: event.conversationId,
    summary: syncedSummary,
    members: nextMembers,
    plan: event.plan !== undefined ? event.plan : same ? current.plan : null,
    board: {
      headSeq,
      sinceSeq: same ? Math.min(current.board.sinceSeq, firstSeq) : 0,
      hasMore: same
        ? current.board.hasMore || (firstSeq > 1 && messages.length >= MAX_CLIENT_BOARD_MESSAGES)
        : firstSeq > 1,
      messages,
    },
    truncated: event.truncated || (same ? current.truncated : false),
    collectedAt: event.updatedAt,
  };
}

/** Merges a freshly fetched HTTP snapshot with any live-synced board messages. */
export function mergeSwarmSnapshots(
  current: AgySwarmSnapshot | null,
  incoming: AgySwarmSnapshot,
): AgySwarmSnapshot {
  if (!current || current.conversationId.toLowerCase() !== incoming.conversationId.toLowerCase()) {
    return incoming;
  }
  const messages = mergeBoardLists(current.board.messages, incoming.board.messages);
  const headSeq = Math.max(incoming.board.headSeq, current.board.headSeq, messages.at(-1)?.seq ?? 0);
  return {
    ...incoming,
    summary: { ...incoming.summary, boardHeadSeq: headSeq },
    board: {
      headSeq,
      sinceSeq: Math.min(incoming.board.sinceSeq, current.board.sinceSeq),
      hasMore: incoming.board.hasMore,
      messages,
    },
  };
}

export function summarizeSwarmCounts(
  input: AgySwarmSnapshot | AgySwarmSummary | null | undefined,
  lifecycle: SwarmLifecycle = 'live',
): SwarmCounts {
  const snapshot = input && 'summary' in input ? input : null;
  const summary: AgySwarmSummary | null = !input ? null : 'summary' in input ? input.summary : input;
  if (!summary) {
    return {
      activeCount: 0, waitingCount: 0, doneCount: 0, stoppedCount: 0, killedCount: 0,
      totalMembers: 0, boardHeadSeq: 0, planDone: 0, planTotal: 0,
      planPercent: 0, hasActiveWorkers: false,
    };
  }
  const members = snapshot?.members ?? [];
  const hasMembers = members.length > 0;
  const doneAgents = new Set<string>();
  for (const msg of snapshot?.board.messages ?? []) {
    if (/\[done\]/i.test(msg.text)) doneAgents.add(msg.agent.toLowerCase());
  }
  const activeCount = hasMembers ? members.filter((m) => m.state === 'working').length : summary.activeCount;
  const waitingCount = hasMembers ? members.filter((m) => m.state === 'waiting').length : summary.waitingCount;
  const stoppedCount = hasMembers ? members.filter((m) => m.state === 'stopped').length : summary.stoppedCount;
  const killedCount = hasMembers ? members.filter((m) => m.state === 'killed').length : summary.killedCount;
  const doneCount = hasMembers
    ? members.filter((m) => m.role === 'worker' && (m.state === 'stopped' || (m.state !== 'working' && doneAgents.has(m.name.toLowerCase())))).length
    : summary.stoppedCount;
  const totalMembers = hasMembers ? members.length : summary.totalMembers;
  return {
    activeCount: lifecycle === 'live' ? activeCount : 0,
    waitingCount: lifecycle === 'live' ? waitingCount : 0,
    doneCount,
    stoppedCount,
    killedCount,
    totalMembers,
    boardHeadSeq: Math.max(summary.boardHeadSeq, snapshot?.board.headSeq ?? 0),
    planDone: summary.planDone,
    planTotal: summary.planTotal,
    planPercent:
      summary.planTotal > 0 ? Math.min(100, Math.round((summary.planDone / summary.planTotal) * 100)) : 0,
    hasActiveWorkers: lifecycle === 'live' && activeCount > 0,
  };
}

/** Detects coordinator `swarm_wait` silent-wait periods while workers remain active. */
export function isCoordinatorSilentWait(
  snapshot: AgySwarmSnapshot | null,
  summary?: AgySwarmSummary | null,
  sessionStatus?: SessionStatus,
): boolean {
  if (deriveSwarmLifecycle(sessionStatus) !== 'live') return false;
  const effective = snapshot?.summary ?? summary ?? null;
  if (!effective || effective.activeCount <= 0) return false;
  if (snapshot && snapshot.members.length > 0) {
    const coordinator = snapshot.members.find((m) => m.role === 'coordinator');
    const workingWorkers = snapshot.members.filter((m) => m.role === 'worker' && m.state === 'working');
    if (coordinator?.state === 'waiting' && workingWorkers.length > 0) return true;
    if (workingWorkers.length > 0 && sessionStatus && sessionStatus !== 'running') return true;
  }
  return effective.waitingCount > 0 || (sessionStatus !== undefined && sessionStatus !== 'running');
}

export function deriveSwarmBannerState({
  snapshot,
  summary,
  sessionStatus,
}: {
  snapshot: AgySwarmSnapshot | null;
  summary?: AgySwarmSummary | null;
  sessionStatus?: SessionStatus;
}): SwarmBannerState {
  const lifecycle = deriveSwarmLifecycle(sessionStatus);
  const effective = snapshot?.summary ?? summary ?? null;
  if (!effective) {
    return {
      visible: false, lifecycle, silentWait: false, title: null, activeCount: 0, waitingCount: 0,
      totalMembers: 0, boardHeadSeq: 0, planDone: 0, planTotal: 0, workingMembers: [],
    };
  }
  const counts = summarizeSwarmCounts(snapshot ?? effective, lifecycle);
  return {
    visible:
      lifecycle === 'live'
        ? counts.activeCount > 0 || counts.waitingCount > 0 || counts.totalMembers > 0
        : counts.totalMembers > 0 || counts.planTotal > 0 || counts.boardHeadSeq > 0,
    lifecycle,
    silentWait: lifecycle === 'live' && isCoordinatorSilentWait(snapshot, effective, sessionStatus),
    title: effective.title,
    activeCount: counts.activeCount,
    waitingCount: counts.waitingCount,
    totalMembers: counts.totalMembers,
    boardHeadSeq: counts.boardHeadSeq,
    planDone: counts.planDone,
    planTotal: counts.planTotal,
    workingMembers:
      lifecycle === 'live'
        ? (snapshot?.members ?? [])
          .filter((member) => member.state === 'working' && member.role === 'worker')
          .map((member) => member.name)
        : [],
  };
}

export function sortSwarmMembers(members: readonly AgySwarmMember[]): AgySwarmMember[] {
  return members.slice().sort((left, right) => {
    if (left.role !== right.role) return left.role === 'coordinator' ? -1 : 1;
    const diff = (MEMBER_STATE_PRIORITY[left.state] ?? 9) - (MEMBER_STATE_PRIORITY[right.state] ?? 9);
    return diff !== 0 ? diff : left.name.localeCompare(right.name);
  });
}

/** Splits board message text into `@mention`, `[done]`, `[stall]`, and `#seq` tokens. */
export function tokenizeBoardMessage(text: string): BoardMessageToken[] {
  if (!text) return [];
  const tokens: BoardMessageToken[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    const value = match[0];
    if (match.index > cursor) tokens.push({ kind: 'text', value: text.slice(cursor, match.index) });
    const lower = value.toLowerCase();
    const kind: BoardMessageTokenKind = value.startsWith('@')
      ? 'mention'
      : lower === '[done]'
        ? 'done'
        : lower === '[stall]'
          ? 'stall'
          : value.startsWith('#')
            ? 'seq'
            : 'text';
    tokens.push({ kind, value });
    cursor = match.index + value.length;
  }
  if (cursor < text.length) tokens.push({ kind: 'text', value: text.slice(cursor) });
  return tokens;
}

export function filterBoardMessages(
  messages: readonly AgySwarmBoardMessage[],
  filter: SwarmBoardFilter,
): AgySwarmBoardMessage[] {
  const agent = filter.agent?.trim().toLowerCase() ?? '';
  const query = filter.query?.trim().toLowerCase() ?? '';
  const tag = filter.tag ?? 'all';
  return messages.filter((msg) => {
    if (agent && agent !== 'all') {
      const hit = msg.agent.toLowerCase() === agent || msg.mentions.some((m) => m.toLowerCase() === agent);
      if (!hit) return false;
    }
    if (tag === 'done' && !/\[done\]/i.test(msg.text)) return false;
    if (tag === 'stall' && !/\[stall\]/i.test(msg.text)) return false;
    if (tag === 'brief' && msg.kind !== 'brief') return false;
    return !query || `#${msg.seq} ${msg.agent} ${msg.text}`.toLowerCase().includes(query);
  });
}

export function findMemberDrilldownSession(
  member: AgySwarmMember,
  sessions: readonly SessionSummary[],
  currentSessionId?: string | null,
): SessionSummary | null {
  const needle = member.name.trim().toLowerCase();
  if (!needle) return null;
  return (
    sessions.find((c) => {
      if (c.id === currentSessionId) return false;
      if (c.provider !== 'agy' && !c.id.startsWith('agy:')) return false;
      const title = c.title.toLowerCase();
      const nativeId = (c.nativeId ?? c.conversationId ?? '').toLowerCase();
      return title === needle || title.includes(`@${needle}`) || nativeId === needle;
    }) ?? null
  );
}

function normalizeSwarmToolName(rawName: string | null | undefined): SwarmToolName | null {
  if (!rawName) return null;
  const cleaned = rawName.trim().toLowerCase().replace(/^[a-z0-9_-]+[:./]/, '');
  return SWARM_TOOL_SET.has(cleaned as SwarmToolName) ? (cleaned as SwarmToolName) : null;
}

function parseArgs(args: unknown): Record<string, unknown> | null {
  if (typeof args === 'string') {
    try { return asRecord(JSON.parse(args)); } catch { return null; }
  }
  return asRecord(args);
}

/** Recognizes AGY Swarm & subagent tool calls in transcript items. */
export function extractSwarmToolSummary(item: Item): SwarmToolSummaryInfo | null {
  const raw = asRecord(item.raw);
  const toolName = normalizeSwarmToolName(
    item.tool?.name ?? readString(raw, 'name') ?? readString(raw, 'tool'),
  );
  if (!toolName) return null;

  const rawArgs = item.tool?.arguments ?? raw?.arguments ?? raw?.input;
  const args = parseArgs(rawArgs);
  const status = item.tool?.status ?? readString(raw, 'status');
  const error = item.tool?.error ?? readString(raw, 'error');
  const exitCode = item.tool?.exitCode ?? readNumber(raw, 'exitCode');
  const statusTone: 'ok' | 'bad' | 'warn' | 'idle' =
    (exitCode !== null && exitCode !== 0) || error || /error|fail|cancel/i.test(status ?? '')
      ? 'bad'
      : /in[\s_-]?progress|running|pending|wait/i.test(status ?? '')
        ? 'warn'
        : status ? 'ok' : 'idle';

  let action: string | null = null;
  let target: string | null = null;
  let preview: string | null = null;
  let sinceSeq: number | null = null;

  if (toolName === 'swarm') {
    action = readString(args, 'action');
    target = readString(args, 'name') ?? readString(args, 'title');
    const brief = readString(args, 'brief');
    preview = brief ? clampText(brief.replace(/\s+/g, ' ').trim(), 120) : readString(args, 'model');
  } else if (toolName === 'post_message') {
    const text = readString(args, 'text') ?? item.text ?? '';
    const mention = /@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/.exec(text);
    target = mention ? `@${mention[1]}` : null;
    preview = text ? clampText(text.replace(/\s+/g, ' ').trim(), 120) : null;
  } else if (toolName === 'read_board') {
    sinceSeq = readNumber(args, 'since');
    const seqs = Array.isArray(args?.seqs) ? args.seqs.filter((n) => typeof n === 'number') : [];
    if (seqs.length > 0) target = seqs.map((seq) => `#${seq}`).join(', ');
    else if (args?.status === true) action = 'status';
  } else if (toolName === 'swarm_wait') {
    sinceSeq = readNumber(args, 'since');
    action = args?.mentions_only === false ? 'all' : 'mentions';
  } else if (toolName === 'invoke_subagent') {
    target = readString(args, 'name') ?? readString(args, 'agent') ?? readString(args, 'subagent');
    const prompt = readString(args, 'prompt') ?? readString(args, 'task') ?? readString(args, 'message');
    preview = prompt ? clampText(prompt.replace(/\s+/g, ' ').trim(), 120) : null;
  }

  return {
    toolName,
    action,
    target,
    preview,
    sinceSeq,
    statusTone,
    statusLabel: status,
    isWait: toolName === 'swarm_wait',
    argumentsBody: item.tool?.argumentsText ?? (rawArgs === undefined ? '' : serializeUnknown(rawArgs)),
    outputBody:
      item.tool?.stdout ?? item.tool?.output ?? (raw?.output !== undefined ? serializeUnknown(raw.output) : ''),
  };
}
