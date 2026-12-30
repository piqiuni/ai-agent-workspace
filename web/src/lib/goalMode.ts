import { desktopBridge, type KeyValueStore } from './desktop';
import { stripInternalSessionXml } from './sessionTitle';
import type { TranscriptStore, TurnView } from './transcriptStore';
import type { SessionStatus } from './api';

export type GoalBannerStatus = 'running' | 'paused' | 'idle' | 'done';

export interface GoalSessionOverride {
  paused: boolean;
  dismissedTurnId: string | null;
  optimisticObjective: string | null;
  optimisticAt: number | null;
  updatedAt: number;
}

export interface ExtractedGoal {
  turnId: string;
  turnIndex: number;
  objective: string;
  turnsSinceGoal: number;
}

export interface GoalBannerState {
  visible: boolean;
  status: GoalBannerStatus;
  objective: string;
  goalTurnId: string | null;
  turnsSinceGoal: number;
  canPause: boolean;
  canContinue: boolean;
}

export const GOAL_STATE_CHANGE_EVENT = 'sovrel:goal-state-change';
const GOAL_COMMAND_RE = /^\/goal(?:\s+([\s\S]+))?$/i;
const MAX_OBJECTIVE_LEN = 120;
const MAX_STORED_SESSIONS = 128;

function storageKey(userId: string): string {
  return `sovrel.goal.state.v1:${userId || 'local'}`;
}

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

function readAllOverrides(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): Record<string, GoalSessionOverride> {
  try {
    const raw = storage.getItem(storageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, GoalSessionOverride>)
      : {};
  } catch {
    return {};
  }
}

function writeAllOverrides(
  userId: string,
  map: Record<string, GoalSessionOverride>,
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, MAX_STORED_SESSIONS);
    storage.setItem(storageKey(userId), JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* private mode / quota */
  }
}

function emitGoalStateChange(hostId: string, sessionId: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(
      new CustomEvent(GOAL_STATE_CHANGE_EVENT, { detail: { hostId, sessionId } }),
    );
  } catch {
    /* headless test environments */
  }
}

export function cleanGoalObjective(raw: string | null | undefined, fallback = ''): string {
  const cleaned = stripInternalSessionXml(raw);
  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find((line) => line.length > 0);
  const source = firstLine || fallback.trim();
  if (!source) return '';
  return source.length > MAX_OBJECTIVE_LEN
    ? `${source.slice(0, MAX_OBJECTIVE_LEN - 1)}…`
    : source;
}

export function parseGoalCommand(prompt: string): { matched: boolean; objective: string } {
  const cleaned = stripInternalSessionXml(prompt).trim();
  const match = cleaned.match(GOAL_COMMAND_RE);
  if (!match) return { matched: false, objective: '' };
  return { matched: true, objective: cleanGoalObjective(match[1] ?? '') };
}

export function readGoalSessionOverride(
  userId: string,
  hostId: string,
  sessionId: string,
  storage?: KeyValueStore,
): GoalSessionOverride | null {
  const all = readAllOverrides(userId, storage);
  return all[sessionKey(hostId, sessionId)] ?? null;
}

function patchGoalOverride(
  userId: string,
  hostId: string,
  sessionId: string,
  updater: (prev: GoalSessionOverride) => GoalSessionOverride | null,
  storage?: KeyValueStore,
): GoalSessionOverride | null {
  const all = readAllOverrides(userId, storage);
  const key = sessionKey(hostId, sessionId);
  const prev: GoalSessionOverride = all[key] ?? {
    paused: false,
    dismissedTurnId: null,
    optimisticObjective: null,
    optimisticAt: null,
    updatedAt: 0,
  };
  const next = updater(prev);
  if (next) {
    all[key] = { ...next, updatedAt: Date.now() };
  } else {
    delete all[key];
  }
  writeAllOverrides(userId, all, storage);
  emitGoalStateChange(hostId, sessionId);
  return next;
}

export function noteGoalSent(
  userId: string,
  hostId: string,
  sessionId: string,
  prompt: string,
  storage?: KeyValueStore,
): boolean {
  const parsed = parseGoalCommand(prompt);
  if (!parsed.matched) return false;
  patchGoalOverride(
    userId,
    hostId,
    sessionId,
    () => ({
      paused: false,
      dismissedTurnId: null,
      optimisticObjective: parsed.objective || null,
      optimisticAt: Date.now(),
      updatedAt: Date.now(),
    }),
    storage,
  );
  return true;
}

export function setGoalPaused(
  userId: string,
  hostId: string,
  sessionId: string,
  paused: boolean,
  storage?: KeyValueStore,
): void {
  patchGoalOverride(
    userId,
    hostId,
    sessionId,
    (prev) => ({
      ...prev,
      paused,
      dismissedTurnId: paused ? prev.dismissedTurnId : null,
      updatedAt: Date.now(),
    }),
    storage,
  );
}

export function dismissGoalForTurn(
  userId: string,
  hostId: string,
  sessionId: string,
  turnId: string,
  storage?: KeyValueStore,
): void {
  patchGoalOverride(
    userId,
    hostId,
    sessionId,
    (prev) => ({
      ...prev,
      paused: false,
      dismissedTurnId: turnId,
      optimisticObjective: null,
      optimisticAt: null,
      updatedAt: Date.now(),
    }),
    storage,
  );
}

export function clearGoalOverride(
  userId: string,
  hostId: string,
  sessionId: string,
  storage?: KeyValueStore,
): void {
  patchGoalOverride(userId, hostId, sessionId, () => null, storage);
}

/**
 * Scans transcript turns newest-first to locate the active `/goal` prompt.
 */
export function extractGoalFromTurns(
  structure: readonly TurnView[],
  store: Pick<TranscriptStore, 'getItem'>,
): ExtractedGoal | null {
  for (let t = structure.length - 1; t >= 0; t -= 1) {
    const turn = structure[t]!;
    for (let i = turn.itemIds.length - 1; i >= 0; i -= 1) {
      const itemId = turn.itemIds[i]!;
      const item = store.getItem(itemId);
      if (!item || !/^user/i.test(item.type)) continue;
      const parsed = parseGoalCommand(item.text ?? '');
      if (parsed.matched) {
        return {
          turnId: turn.id,
          turnIndex: t,
          objective: parsed.objective,
          turnsSinceGoal: structure.length - t,
        };
      }
    }
  }
  return null;
}

export function deriveGoalBannerState(input: {
  userId: string;
  hostId: string;
  sessionId: string;
  sessionTitle?: string | null;
  sessionStatus?: SessionStatus | null;
  running: boolean;
  structure: readonly TurnView[];
  store: Pick<TranscriptStore, 'getItem'>;
  override?: GoalSessionOverride | null;
}): GoalBannerState {
  const hidden: GoalBannerState = {
    visible: false,
    status: 'done',
    objective: '',
    goalTurnId: null,
    turnsSinceGoal: 0,
    canPause: false,
    canContinue: false,
  };
  const extracted = extractGoalFromTurns(input.structure, input.store);
  const override =
    input.override !== undefined
      ? input.override
      : readGoalSessionOverride(input.userId, input.hostId, input.sessionId);

  const hasOptimistic =
    Boolean(override?.optimisticAt) &&
    override?.dismissedTurnId !== '__optimistic__' &&
    (!extracted || (override!.optimisticAt ?? 0) > 0 && !extracted.objective);

  if (!extracted && !hasOptimistic) return hidden;

  const activeTurnId = extracted?.turnId ?? '__optimistic__';
  if (override?.dismissedTurnId && override.dismissedTurnId === activeTurnId) {
    return hidden;
  }

  const objective =
    cleanGoalObjective(extracted?.objective) ||
    cleanGoalObjective(override?.optimisticObjective) ||
    cleanGoalObjective(input.sessionTitle);
  const isRunning = input.running || input.sessionStatus === 'running';
  const status: GoalBannerStatus = override?.paused
    ? 'paused'
    : isRunning
      ? 'running'
      : 'idle';

  return {
    visible: true,
    status,
    objective,
    goalTurnId: activeTurnId,
    turnsSinceGoal: extracted?.turnsSinceGoal ?? 1,
    canPause: isRunning && !override?.paused,
    canContinue: !isRunning || Boolean(override?.paused),
  };
}

export function buildGoalContinuePrompt(objective: string, locale: string): string {
  const clean = cleanGoalObjective(objective);
  const isZh = locale.toLowerCase().startsWith('zh');
  if (isZh) {
    return clean
      ? `请继续推进当前 /goal 目标：${clean}`
      : '请继续推进当前 /goal 目标。';
  }
  return clean
    ? `Please continue working toward the current /goal: ${clean}`
    : 'Please continue working toward the current /goal.';
}
