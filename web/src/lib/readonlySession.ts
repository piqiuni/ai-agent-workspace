import {
  api,
  type NewSessionPermission,
  type ProviderId,
  type SessionSummary,
  type Workspace,
} from './api';
import type { DraftSessionSeed } from './draftSession';
import type { TranscriptStore, TurnView } from './transcriptStore';
import { normalizeWorkspacePath } from './workspaceTabs';
import type { SessionExternalActivityEvidence } from '../../../server/src/sessions/ownershipEvidence';

export type ReadonlyMirrorKind = 'paseo' | 'agy-local';
export type SessionInteractionMode = 'paseo-mirror' | 'external-busy' | 'agy-local-direct' | null;

export interface ExternalBusyNoticeState {
  sessionId: string;
  message: string;
  observedActive: boolean;
  evidence: SessionExternalActivityEvidence;
}

type OwnershipSnapshot = Pick<
  SessionSummary,
  'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
>;

const MAX_EXTERNAL_EVIDENCE_LIFETIME_MS = 10 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;

export function hasFreshExternalActivity(
  session: OwnershipSnapshot | null | undefined,
  now = Date.now(),
): boolean {
  const evidence = session?.externalActivity;
  if (!evidence) return false;
  if (!Number.isFinite(evidence.observedAt) || !Number.isFinite(evidence.expiresAt)) {
    return false;
  }
  if (
    evidence.observedAt <= 0 ||
    evidence.expiresAt <= evidence.observedAt ||
    evidence.observedAt > now + MAX_CLOCK_SKEW_MS ||
    evidence.expiresAt <= now
  ) {
    return false;
  }
  return evidence.expiresAt - evidence.observedAt <= MAX_EXTERNAL_EVIDENCE_LIFETIME_MS;
}

/**
 * Keeps the client's ownership view bounded even if a sparse stream merge or an
 * older server payload omitted the canonical reset fields.
 */
export function normalizeSessionOwnership<T extends OwnershipSnapshot>(
  session: T,
  now = Date.now(),
): T {
  if (session.status === 'idle' || session.status === 'error') {
    return {
      ...session,
      liveOwner: null,
      externalBusy: false,
      externalActivity: null,
    };
  }
  if (hasFreshExternalActivity(session, now)) {
    return {
      ...session,
      liveOwner: 'external',
      externalBusy: true,
    };
  }
  if (session.externalBusy === true || session.liveOwner === 'external' || session.externalActivity) {
    return {
      ...session,
      status:
        (session.status === 'running' || session.status === 'waiting') && session.liveOwner !== 'hub'
          ? 'idle'
          : session.status,
      liveOwner: session.liveOwner === 'hub' ? 'hub' : null,
      externalBusy: false,
      externalActivity: null,
    };
  }
  return session;
}

export function isSessionExternallyActive(
  session:
    | Pick<SessionSummary, 'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'>
    | null
    | undefined,
  now = Date.now(),
): boolean {
  if (!session) return false;
  const normalized = normalizeSessionOwnership(session, now);
  return (
    normalized.externalBusy === true &&
    normalized.liveOwner === 'external'
  );
}

export function createExternalBusyNotice(
  sessionId: string,
  message: string,
  session?: Pick<
    SessionSummary,
    'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
  > | null,
  now = Date.now(),
): ExternalBusyNoticeState {
  const existing = session?.externalActivity;
  const evidence: SessionExternalActivityEvidence =
    existing &&
    session &&
    hasFreshExternalActivity({ ...session, externalActivity: existing }, now)
      ? existing
      : {
          source: 'send-conflict',
          observedAt: now,
          expiresAt: now + 15_000,
        };
  return {
    sessionId,
    message,
    observedActive: isSessionExternallyActive(session),
    evidence,
  };
}

/**
 * Reconciles a 409 `session_busy_external` notice against the latest session summary.
 * Prevents first-frame clearing when the local summary is still stale `'idle'`:
 * only clears automatically once external activity has been observed and then
 * transitioned back to idle (or when `confirmedIdle` is explicitly set after a
 * manual refresh/recheck).
 */
export function reconcileExternalBusyNotice(
  notice: ExternalBusyNoticeState | null,
  session:
    | Pick<SessionSummary, 'id' | 'status' | 'liveOwner' | 'externalBusy'>
    | null
    | undefined,
  options: { confirmedIdle?: boolean } = {},
): ExternalBusyNoticeState | null {
  if (!notice) return null;
  if (!session) return notice;
  if (session.id !== notice.sessionId) return null;
  const normalized = normalizeSessionOwnership(session);
  if (isSessionExternallyActive(normalized)) {
    return notice.observedActive ? notice : { ...notice, observedActive: true };
  }
  if (normalized.status === 'idle' && normalized.externalBusy !== true) {
    if (options.confirmedIdle || notice.observedActive) {
      return null;
    }
  }
  return notice;
}

export function isPaseoSession(
  sessionId: string | null | undefined,
  session?: Pick<SessionSummary, 'id' | 'source'> | null,
): boolean {
  const id = sessionId ?? session?.id ?? '';
  return id.startsWith('paseo:') || session?.source === 'paseo';
}

export function isLocalAgySession(
  sessionId: string | null | undefined,
  session?: Pick<SessionSummary, 'id' | 'source' | 'provider'> | null,
): boolean {
  if (isPaseoSession(sessionId, session)) return false;
  return session?.source === 'agy-local';
}

export function isExternalBusySession(
  sessionId: string | null | undefined,
  session?: Pick<
    SessionSummary,
    'id' | 'source' | 'provider' | 'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
  > | null,
): boolean {
  if (!session || isPaseoSession(sessionId, session)) return false;
  const normalized = normalizeSessionOwnership(session);
  if (normalized.externalBusy === true) return true;
  return (
    isLocalAgySession(sessionId, session) &&
    normalized.status === 'running' &&
    normalized.liveOwner === 'external'
  );
}

/**
 * Distinguishes the three user-facing interaction states for local/Paseo sessions:
 * 1. `paseo-mirror`: standalone Paseo mirror without an underlying native log (read-only + Continue in Sovrel).
 * 2. `external-busy`: native conversation currently driven by an external process (live follow; auto-unlocks when idle).
 * 3. `agy-local-direct`: idle native local AGY session (directly resumable via Composer; lightweight top banner only).
 */
export function sessionInteractionMode(
  sessionId: string | null | undefined,
  session?: Pick<SessionSummary, 'id' | 'source' | 'provider' | 'status' | 'liveOwner' | 'externalBusy'> | null,
): SessionInteractionMode {
  if (isPaseoSession(sessionId, session)) return 'paseo-mirror';
  if (isExternalBusySession(sessionId, session)) return 'external-busy';
  if (isLocalAgySession(sessionId, session)) return 'agy-local-direct';
  return null;
}

export function readonlyMirrorKind(
  sessionId: string | null | undefined,
  session?: Pick<SessionSummary, 'id' | 'source' | 'provider'> | null,
): ReadonlyMirrorKind | null {
  if (isPaseoSession(sessionId, session)) return 'paseo';
  if (isLocalAgySession(sessionId, session)) return 'agy-local';
  return null;
}

export function sessionProviderIdentity(
  session: SessionSummary | null | undefined,
): string | null {
  if (!session) return null;
  if (session.paseoProvider) return session.paseoProvider;
  if (session.provider) return session.provider;
  if (session.id.startsWith('agy:')) return 'agy';
  if (session.id.startsWith('claude:')) return 'claude-code';
  if (session.source === 'paseo') return 'paseo';
  return null;
}

export function sessionProviderModelIdentity(
  session: SessionSummary | null | undefined,
): string | null {
  const provider = sessionProviderIdentity(session);
  const model = session?.model?.trim() || null;
  if (!provider && !model) return null;
  return [provider, model].filter(Boolean).join(' · ');
}

/**
 * Only pure Paseo mirror entries (without an underlying native session) stay
 * locked read-only. Idle local AGY sessions now unlock direct resume.
 */
export function isReadonlyMirrorSession(
  sessionId: string | null | undefined,
  session?: Pick<SessionSummary, 'id' | 'source' | 'provider'> | null,
): boolean {
  return isPaseoSession(sessionId, session);
}

const MAX_SUMMARY_MESSAGES = 10;
const MAX_MESSAGE_CHARS = 900;
const MAX_TOTAL_SUMMARY_CHARS = 6_000;

function clipMessage(text: string, limit: number): string {
  const clean = text.trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit)}…`;
}

/**
 * Builds a bounded, human-readable context handoff summary from a read-only
 * Paseo or local AGY transcript so the user can continue in a fresh Sovrel
 * session or copy context to the clipboard without ever writing back to Paseo.
 */
export function buildReadonlyContinuationContext(
  session: SessionSummary | null,
  structure: readonly TurnView[],
  store: TranscriptStore,
): string {
  const kind = readonlyMirrorKind(session?.id, session);
  const sourceLabel =
    kind === 'paseo'
      ? `Paseo (${session?.paseoProvider ?? session?.provider ?? 'codex'})`
      : 'AGY (local)';
  const headerLines = [
    `Continued from ${sourceLabel} session: ${session?.title || 'Untitled session'}`,
    session?.cwd ? `Workspace: ${session.cwd}` : null,
    session?.model ? `Model: ${session.model}` : null,
  ].filter(Boolean);

  const messages: Array<{ role: 'User' | 'Assistant'; text: string }> = [];
  for (const turn of structure) {
    for (const itemId of turn.itemIds) {
      const item = store.getItem(itemId);
      if (!item?.text?.trim()) continue;
      const normalizedType = item.type.toLowerCase().replace(/[_\s-]/g, '');
      if (normalizedType === 'usermessage') {
        messages.push({ role: 'User', text: clipMessage(item.text, MAX_MESSAGE_CHARS) });
      } else if (normalizedType === 'agentmessage') {
        messages.push({ role: 'Assistant', text: clipMessage(item.text, MAX_MESSAGE_CHARS) });
      }
    }
  }

  const recent = messages.slice(-MAX_SUMMARY_MESSAGES);
  const bodyLines: string[] = [];
  let chars = 0;
  for (const entry of recent) {
    const line = `[${entry.role}]\n${entry.text}`;
    if (chars + line.length > MAX_TOTAL_SUMMARY_CHARS && bodyLines.length > 0) break;
    bodyLines.push(line);
    chars += line.length;
  }

  const sections = [headerLines.join('\n')];
  if (bodyLines.length > 0) {
    sections.push(`Recent context (${recent.length}/${messages.length} messages):\n\n${bodyLines.join('\n\n')}`);
  } else if (session?.preview) {
    sections.push(`Preview:\n${session.preview}`);
  }
  sections.push('Please review the context above and continue assisting from where we left off.');
  return sections.join('\n\n');
}

function matchingWorkspaceId(
  hostId: string,
  session: SessionSummary | null,
  workspaces: readonly Workspace[],
): string | null {
  if (session?.workspaceId) return session.workspaceId;
  const cwd = session?.cwd ? normalizeWorkspacePath(session.cwd) : '';
  if (!cwd) return null;
  const match = workspaces
    .filter((ws) => ws.hostId === hostId)
    .map((ws) => ({ ws, root: normalizeWorkspacePath(ws.cwd) }))
    .filter(
      ({ root }) =>
        Boolean(root) &&
        (cwd === root || (root === '/' ? cwd.startsWith('/') : cwd.startsWith(`${root}/`))),
    )
    .sort((left, right) => right.root.length - left.root.length)[0];
  return match?.ws.id ?? null;
}

/**
 * Builds a draft-session seed for "Continue in Sovrel" that strictly preserves
 * the original session's Host, Workspace ID, and `cwd` (never falling back to
 * gateway's working directory), prefills the context summary, and lets the user
 * freely switch between Codex / AGY / Claude before sending.
 */
export function prepareReadonlyContinuationDraft(options: {
  hostId: string;
  session: SessionSummary | null;
  workspaces: readonly Workspace[];
  contextSummary: string;
  provider?: ProviderId;
}): DraftSessionSeed {
  const { hostId, session, workspaces, contextSummary, provider } = options;
  const workspaceId = matchingWorkspaceId(hostId, session, workspaces);
  const kind = readonlyMirrorKind(session?.id, session);
  const sourceLabel =
    kind === 'paseo'
      ? `Paseo · ${session?.title || 'Session'}`
      : `AGY · ${session?.title || 'Session'}`;
  const inferredProvider: ProviderId =
    provider ??
    (kind === 'agy-local' || session?.provider === 'agy' ? 'agy' : 'codex');

  return {
    hostId,
    workspaceId,
    cwd: session?.cwd ?? null,
    provider: inferredProvider,
    initialText: contextSummary,
    lockWorkspace: true,
    sourceLabel,
  };
}

/**
 * Starts a fresh Sovrel session on the exact same Host & Workspace / `cwd`
 * using the chosen Agent provider (Codex or AGY) without silently falling back
 * to gateway's process directory.
 */
export async function continueReadonlySessionInSovrel(options: {
  hostId: string;
  session: SessionSummary | null;
  workspaces: readonly Workspace[];
  contextSummary: string;
  provider?: 'codex' | 'agy';
  model?: string | null;
  effort?: string | null;
  permission?: NewSessionPermission;
}): Promise<SessionSummary> {
  const {
    hostId,
    session,
    workspaces,
    contextSummary,
    provider = 'codex',
    model = null,
    effort = null,
    permission = 'default',
  } = options;
  const workspaceId = matchingWorkspaceId(hostId, session, workspaces);
  const cwd = session?.cwd ?? undefined;
  const created = await api.createSession(hostId, {
    provider,
    workspaceId: workspaceId ?? undefined,
    cwd,
    model: provider === 'codex' && model ? model : undefined,
    permission: provider === 'codex' ? permission : 'default',
  });
  if (created.provider === 'agy') {
    await api.agySend(hostId, created.sessionId, contextSummary);
  } else {
    await api.sendMessage(hostId, created.sessionId, {
      text: contextSummary,
      mode: 'auto',
      model: model || undefined,
      effort: effort || undefined,
      permission,
    });
  }
  return {
    ...created.session,
    id: created.sessionId,
    cwd: created.session.cwd ?? cwd ?? null,
    workspaceId: created.session.workspaceId ?? workspaceId,
    provider: created.provider,
  };
}
