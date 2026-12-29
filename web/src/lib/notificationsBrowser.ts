import { api, type Host, type PendingRequest } from './api';
import { loadAttentionMuted } from './attention';
import type { AttentionSnapshot, CompletionSource, NotificationTarget } from './desktop';
import {
  loadNotificationSettings,
  notificationKey,
  sendBrowserNotification,
  type NotificationIntent,
} from './notifications';

const POLL_INTERVAL_MS = 30_000;
const MAX_NOTIFICATIONS_PER_POLL = 24;
const COMPLETION_TTL_MS = 15 * 60 * 1000;

const COMPLETION_SOURCES: CompletionSource[] = [
  { provider: 'codex', source: 'codex-turn-event', reliable: true },
  { provider: 'agy', source: 'unknown', reliable: false },
  { provider: 'claude-code', source: 'unknown', reliable: false },
];

function readString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function pendingRequestId(request: PendingRequest): string | null {
  if (typeof request.id === 'string' && request.id.trim()) return request.id;
  if (typeof request.id === 'number') return String(request.id);
  return null;
}

function actionableApproval(method: string): boolean {
  return (
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval'
  );
}

function approvalIntent(
  host: Host,
  request: PendingRequest,
  now: number,
): NotificationIntent | null {
  if (!actionableApproval(request.method)) return null;
  const requestId = pendingRequestId(request);
  const params = recordOf(request.params);
  const sessionId = readString(params, 'threadId');
  if (!requestId || !sessionId) return null;
  const createdAt =
    typeof request.at === 'number' && Number.isFinite(request.at)
      ? request.at
      : now;
  const target: NotificationTarget = {
    kind: 'approval',
    hostId: host.id,
    sessionId,
    requestId,
    turnId: null,
    createdAt,
  };
  return {
    key: notificationKey('approval', target),
    kind: 'approval',
    hostLabel: host.name,
    target,
  };
}

function failureIntent(
  failure: Record<string, unknown>,
  now: number,
): NotificationIntent | null {
  const hostId = readString(failure, 'hostId');
  const sessionId = readString(failure, 'threadId');
  const turnId = readString(failure, 'turnId');
  if (!hostId || !sessionId || !turnId) return null;
  const createdAt =
    typeof failure.at === 'number' && Number.isFinite(failure.at)
      ? failure.at
      : now;
  const target: NotificationTarget = {
    kind: 'failure',
    hostId,
    sessionId,
    requestId: null,
    turnId,
    createdAt,
  };
  return {
    key: notificationKey('failure', target),
    kind: 'failure',
    hostLabel: readString(failure, 'hostName') ?? '',
    target,
  };
}

function completionIntent(
  completion: Record<string, unknown>,
  now: number,
): NotificationIntent | null {
  if (completion.status !== 'completed') return null;
  const provider =
    readString(completion, 'provider') ??
    readString(completion, 'providerId') ??
    'codex';
  if (provider !== 'codex') return null;
  const hostId = readString(completion, 'hostId');
  const sessionId = readString(completion, 'threadId');
  const turnId = readString(completion, 'turnId');
  if (!hostId || !sessionId || !turnId) return null;
  const createdAt =
    typeof completion.endedAt === 'number' && Number.isFinite(completion.endedAt)
      ? completion.endedAt
      : typeof completion.at === 'number' && Number.isFinite(completion.at)
        ? completion.at
        : now;
  const target: NotificationTarget = {
    kind: 'completion',
    hostId,
    sessionId,
    requestId: null,
    turnId,
    createdAt,
  };
  return {
    key: notificationKey('completion', target),
    kind: 'completion',
    hostLabel: readString(completion, 'hostName') ?? '',
    target,
  };
}

interface BrowserNotificationMemory {
  approvalSeen: Set<string> | null;
  approvalsCurrent: Set<string>;
  failureBaseline: Set<string> | null;
  failureNew: Set<string>;
  completionBaseline: Set<string> | null;
  completionNew: Map<string, number>;
}

function newMemory(): BrowserNotificationMemory {
  return {
    approvalSeen: null,
    approvalsCurrent: new Set(),
    failureBaseline: null,
    failureNew: new Set(),
    completionBaseline: null,
    completionNew: new Map(),
  };
}

function observeApprovals(memory: BrowserNotificationMemory, intents: NotificationIntent[]): NotificationIntent[] {
  memory.approvalsCurrent = new Set(intents.map((intent) => intent.key));
  if (memory.approvalSeen === null) {
    memory.approvalSeen = new Set(memory.approvalsCurrent);
    return [];
  }
  const fresh = intents.filter((intent) => !memory.approvalSeen!.has(intent.key));
  for (const intent of intents) memory.approvalSeen!.add(intent.key);
  return fresh;
}

function observeFailures(memory: BrowserNotificationMemory, intents: NotificationIntent[]): NotificationIntent[] {
  if (memory.failureBaseline === null) {
    memory.failureBaseline = new Set(intents.map((intent) => intent.key));
    return [];
  }
  const fresh = intents.filter(
    (intent) =>
      !memory.failureBaseline!.has(intent.key) &&
      !memory.failureNew.has(intent.key),
  );
  for (const intent of fresh) memory.failureNew.add(intent.key);
  return fresh;
}

function observeCompletions(
  memory: BrowserNotificationMemory,
  intents: NotificationIntent[],
  now: number,
): NotificationIntent[] {
  for (const [key, expiresAt] of memory.completionNew) {
    if (expiresAt > now) break;
    memory.completionNew.delete(key);
    memory.completionBaseline?.add(key);
  }
  if (memory.completionBaseline === null) {
    memory.completionBaseline = new Set(intents.map((intent) => intent.key));
    return [];
  }
  const fresh = intents.filter(
    (intent) =>
      !memory.completionBaseline!.has(intent.key) &&
      !memory.completionNew.has(intent.key),
  );
  for (const intent of fresh) {
    memory.completionNew.set(intent.key, now + COMPLETION_TTL_MS);
  }
  return fresh;
}

async function scan(): Promise<{
  hosts: Host[];
  approvalIntents: NotificationIntent[];
  failureIntents: NotificationIntent[];
  completionIntents: NotificationIntent[];
  running: number;
} | null> {
  try {
    const now = Date.now();
    const hosts = (await api.hosts()).hosts.filter(
      (host) => host.enabled !== false,
    );
    const approvalIntents: NotificationIntent[] = [];
    for (const host of hosts) {
      if (host.status !== 'online') continue;
      try {
        const snapshot = await api.requests(host.id);
        if (!snapshot.connected || snapshot.hostStatus !== 'online') continue;
        for (const request of snapshot.requests) {
          const intent = approvalIntent(host, request, now);
          if (intent) approvalIntents.push(intent);
        }
      } catch {
        // A failed Host read is unobserved, not an empty approval set.
      }
    }
    const failures = await api.sessionFailures(50);
    const activity = await api.sessionActivity(50);
    return {
      hosts,
      approvalIntents,
      failureIntents: failures.failures
        .map((failure) => failureIntent(failure as unknown as Record<string, unknown>, now))
        .filter((intent): intent is NotificationIntent => Boolean(intent)),
      completionIntents: activity.completions
        .map((completion) => completionIntent(completion as unknown as Record<string, unknown>, now))
        .filter((intent): intent is NotificationIntent => Boolean(intent)),
      running: activity.runningCount,
    };
  } catch {
    return null;
  }
}

async function boundedScan(): Promise<Awaited<ReturnType<typeof scan>>> {
  return Promise.race([
    scan(),
    new Promise<null>((resolve) => {
      window.setTimeout(() => resolve(null), 15_000);
    }),
  ]);
}

async function deliver(
  intents: NotificationIntent[],
  settings = loadNotificationSettings(),
): Promise<void> {
  if (!settings.enabled) return;
  let delivered = 0;
  for (const intent of intents) {
    if (delivered >= MAX_NOTIFICATIONS_PER_POLL) return;
    if (
      (intent.kind === 'approval' && !settings.approvals) ||
      (intent.kind === 'failure' && !settings.failures) ||
      (intent.kind === 'completion' && !settings.completions)
    ) {
      continue;
    }
    delivered += 1;
    await sendBrowserNotification(intent, settings);
  }
}

/**
 * Page-lived browser/PWA attention adapter. It mirrors the native worker's
 * identity rules and never attempts background push after the page closes.
 */
export function startBrowserAttentionMonitor(
  onSnapshot: (snapshot: AttentionSnapshot) => void,
): () => void {
  const memory = newMemory();
  let disposed = false;
  let running = false;

  const isDocHidden = () => typeof document !== 'undefined' && document.hidden;

  const poll = async () => {
    if (disposed || running || isDocHidden()) return;
    running = true;
    try {
      const result = await boundedScan();
      if (!result || disposed) return;
      const now = Date.now();
      const approvals = observeApprovals(memory, result.approvalIntents);
      const failures = observeFailures(memory, result.failureIntents);
      const completions = observeCompletions(memory, result.completionIntents, now);
      onSnapshot({
        approvals: memory.approvalsCurrent.size,
        failures: memory.failureNew.size,
        completed: memory.completionNew.size,
        running: result.running,
        muted: loadAttentionMuted(),
        completionSources: COMPLETION_SOURCES,
      });
      const settings = loadNotificationSettings();
      await deliver([...approvals, ...failures, ...completions], settings);
    } finally {
      running = false;
    }
  };

  const onVisibilityChange = () => {
    if (!isDocHidden()) void poll();
  };

  if (!isDocHidden()) void poll();
  const timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return () => {
    disposed = true;
    window.clearInterval(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}
