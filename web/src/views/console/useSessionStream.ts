import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  api,
  type AcpConfigOption,
  type AcpUsage,
  type AgySwarmSnapshot,
  type AgySwarmSummary,
  type AgySwarmUpdateEvent,
  type ApprovalEvent,
  type Item,
  type SessionStatus,
  type SessionSummary,
  type Turn,
} from '../../lib/api';
import {
  applyAgySwarmUpdate,
  readAgySwarmUpdateEvent,
} from '../../lib/agySwarmModel';
import { asRecord, normalizeTimestamp, readString } from '../../lib/format';
import { dispatchSendActivity } from '../../lib/optimisticSend';
import { readUsage } from '../../lib/sessionUsage';
import { markUsageDirty } from '../usage/usageAutoSync';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import {
  advanceSessionOpen,
  beginSessionOpen,
  SESSION_OPEN_TIMEOUT_MS,
  timeoutSessionOpen,
  type SessionOpenProgress,
} from '../../lib/sessionOpenLifecycle';
import {
  connectAgyStream,
  connectSessionStream,
  type StreamCallbacks,
  type StreamHandle,
  type StreamPhase,
} from '../../lib/sse';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import { createItemBatcher } from './itemBatcher';
import {
  resolveAgyConversationId,
  type SessionStreamRef,
} from '../../lib/sessionStream';
import type { BoundCapabilityDescriptor } from '../../lib/providerCapability';
import type {
  ClaudeSetupState,
  ClaudeTranscriptDetail,
} from '../../lib/claudeTerminalReadiness';
import { useSessionProjectionTps } from './useSessionProjectionTps';
import { useT } from '../../i18n/store';
import { createSessionHistory } from './sessionHistory';
import {
  isRunningStatus,
  isTurnRecord,
  lastRunningTurnView,
  latestRunningTurn,
  messageOf,
  readAcpConfigOptions,
  readApprovalEvent,
  readItemEvent,
  readPendingRequest,
  readSnapshot,
  readStatusEvent,
  readTurn,
  sessionKey,
} from './sessionEvents';
import {
  mergeStreamSessionSummary,
  normalizeStreamSessionSummary,
  resolveSessionStreamTransport,
} from './streamSessionSummary';

import type {
  SessionStreamController,
  UseSessionStreamOptions,
} from './useSessionStreamTypes';

export { mergeStreamSessionSummary };
export type { SessionStreamController, UseSessionStreamOptions };

function addApproval(
  current: ApprovalEvent[],
  approval: ApprovalEvent,
): ApprovalEvent[] {
  return current.some((entry) => entry.approvalId === approval.approvalId)
    ? current
    : [...current, approval];
}

export function useSessionStream({
  userId = null,
  store,
  streamRef,
  tabSessionsByHost,
  selectedHostId,
  selectedClaude,
  streamRetryKey,
  markReadSession,
  markIndexedSessionRead,
  patchSessionSummary,
  patchSessionStatus,
  patchSessionSwarmSummary,
  setSession,
  setRunningStarts,
  setError,
  tpsClock,
}: UseSessionStreamOptions): SessionStreamController {
  const { t } = useT();
  const projectionTps = useSessionProjectionTps(
    `${userId ?? ''}:${streamRef?.key ?? ''}:${streamRetryKey}`,
  );
  const [structure, setStructure] = useState<TurnView[]>([]);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [hasServerOlder, setHasServerOlder] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const historyRef = useRef<ReturnType<typeof createSessionHistory> | null>(null);
  const [streamPhase, setStreamPhase] = useState<StreamPhase>('connecting');
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [sessionOpen, setSessionOpen] = useState<SessionOpenProgress>(
    beginSessionOpen(),
  );
  const [approvals, setApprovals] = useState<ApprovalEvent[]>([]);
  const [acpUsage, setAcpUsage] = useState<AcpUsage | null>(null);
  const [acpConfigOptions, setAcpConfigOptions] = useState<AcpConfigOption[]>([]);
  const [swarmEvent, setSwarmEvent] = useState<AgySwarmUpdateEvent | null>(null);
  const [swarmSnapshot, setSwarmSnapshot] = useState<AgySwarmSnapshot | null>(null);
  const [claudeCapability, setClaudeCapability] = useState<
    BoundCapabilityDescriptor | undefined
  >(undefined);
  const [claudeDetail, setClaudeDetail] =
    useState<ClaudeTranscriptDetail | null>(null);
  const [claudeSetup, setClaudeSetup] = useState<ClaudeSetupState | null>(null);
  const [claudeCapabilityReload, setClaudeCapabilityReload] = useState(0);

  useEffect(() => {
    store.setStructureListener((next) => setStructure(next));
    return () => store.setStructureListener(null);
  }, [store]);

  // One stream per stable identity. Index metadata is deliberately absent from
  // these dependencies: a summary patch or a 220ms search refresh must never
  // reset the transcript or open a second SSE connection.
  useEffect(() => {
    const ref = streamRef;
    setHasServerOlder(false);
    setLoadingOlderHistory(false);
    setStreamAttempt(0);
    setAcpUsage(null);
    setAcpConfigOptions([]);
    setClaudeDetail(null);
    setClaudeSetup(null);
    historyRef.current = null;
    if (!ref || ref.surface !== 'agent') {
      setStructure([]);
      store.reset([]);
      setApprovals([]);
      setSwarmEvent(null);
      setSwarmSnapshot(null);
      setStreamPhase('stopped');
      setSessionLoading(false);
      setSessionOpen((current) =>
        advanceSessionOpen(beginSessionOpen(), 'ready'),
      );
      if (ref?.surface === 'terminal') {
        const indexed =
          tabSessionsByHost.get(ref.hostId)?.find(
            (entry) => entry.id === ref.sessionId,
          ) ?? null;
        if (indexed) setSession(indexed);
      } else if (ref?.surface === 'service') {
        setSession(null);
      }
      return;
    }

    const hostId = ref.hostId;
    const sessionId = ref.sessionId;
    let indexedBaseline =
      tabSessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ?? null;
    const isPaseo = sessionId.startsWith('paseo:');
    const agyId = !isPaseo ? resolveAgyConversationId(sessionId, indexedBaseline, ref.provider) : null;
    const transport = resolveSessionStreamTransport({
      sessionId,
      agyId,
      provider: ref.provider,
    });
    const claude = transport === 'claude-rest';
    const normalizeSummary = (incoming: SessionSummary): SessionSummary =>
      normalizeStreamSessionSummary(incoming, {
        sessionId,
        isPaseo,
        agyId,
        fallbackProvider: indexedBaseline?.provider ?? ref.provider,
      });
    const key = sessionKey(hostId, sessionId);
    let active = true;
    let handle: StreamHandle | null = null;
    let delivered = false;
    store.reset([]);
    const history = createSessionHistory(hostId, sessionId, store, setLoadingOlderHistory,
      setHasServerOlder, cause => setError(messageOf(cause, t('console.error.openSession'))));
    historyRef.current = history;
    setApprovals([]);
    setSwarmEvent(null);
    setSwarmSnapshot(null);
    setError('');
    const startedAt = Date.now();
    let openSettled = false;
    let openTimeout: number | null = null;
    let fallback: number | null = null;
    const isDocHidden = () => typeof document !== 'undefined' && document.hidden;
    setSessionOpen(beginSessionOpen(startedAt));
    const clearOpenTimeout = () => {
      if (openTimeout !== null) {
        window.clearTimeout(openTimeout);
        openTimeout = null;
      }
    };
    const clearFallback = () => {
      if (fallback !== null) {
        window.clearTimeout(fallback);
        fallback = null;
      }
    };
    const settleOpen = (
      phase: SessionOpenProgress['phase'],
      detail = '',
    ): boolean => {
      if (!active || openSettled) return false;
      openSettled = true;
      clearOpenTimeout();
      setSessionOpen((current) =>
        advanceSessionOpen(current, phase, { detail, at: Date.now() }),
      );
      setSessionLoading(false);
      return true;
    };
    const startOpenTimeout = () => {
      clearOpenTimeout();
      if (openSettled) return;
      openTimeout = window.setTimeout(() => {
        if (!active || openSettled) return;
        openSettled = true;
        setSessionOpen((current) => timeoutSessionOpen(current, Date.now()));
        setSessionLoading(false);
        clearFallback();
        handle?.close();
        handle = null;
      }, SESSION_OPEN_TIMEOUT_MS);
    };
    startOpenTimeout();
    if (claude) {
      setSessionLoading(true);
      setStreamPhase('stopped');
      setSessionOpen((current) =>
        advanceSessionOpen(current, 'loading-transcript'),
      );
      void api
        .session(hostId, sessionId, { turns: 100 })
        .then((detail) => {
          if (!active || openSettled) return;
          setSession(detail.session);
          setClaudeDetail({
            hostId,
            sessionId,
            cwd: detail.session.cwd ?? null,
          });
          store.reset(detail.turns);
          setHasServerOlder(detail.hasOlder === true);
          if (detail.usage) {
            const parsed = readUsage(detail.usage);
            if (parsed) setAcpUsage(parsed);
          }
          delivered = true;
          markIndexedSessionRead(hostId, {
            ...detail.session,
            provider: 'claude-code',
            nativeId: sessionId.slice('claude:'.length),
          });
          settleOpen('ready');
        })
        .catch((cause: unknown) => {
          if (!active || openSettled) return;
          const message = messageOf(cause, t('console.error.openClaude'));
          settleOpen('failed', message);
          setError(message);
        })
        .finally(() => {
          if (active) setSessionLoading(false);
        });
      return () => {
        active = false;
        history.close();
        if (openTimeout !== null) window.clearTimeout(openTimeout);
        markReadSession(key);
      };
    }
    setSessionLoading(true);
    setStreamPhase('connecting');
    const itemBatcher = createItemBatcher<Item>((turnId, item) =>
      store.upsertItem(turnId, item),
    );
    const projectionBridge = projectionTps.open({ userId, hostId, sessionId, providerId: ref.provider, clock: tpsClock });
    const streamCallbacks: StreamCallbacks = {
      onPhase: (phase, attempt, detail) => {
        if (!active) return;
        setStreamPhase(phase);
        setStreamAttempt(attempt);
        if (!openSettled && phase === 'live') {
          setSessionOpen((current) =>
            advanceSessionOpen(current, 'loading-transcript'),
          );
        } else if (!openSettled && phase === 'retrying') {
          setSessionOpen((current) =>
            advanceSessionOpen(current, 'retrying', {
              attempt,
              detail: detail ?? '',
            }),
          );
        } else if (!openSettled && phase === 'failed') {
          settleOpen('failed', detail ?? t('console.error.stream'));
        }
        if (phase === 'retrying' && !agyId) setApprovals([]);
      },
      onEvent: (event, data) => {
        if (!active) return;
        const projection = projectionBridge.onEvent(event, data);
        const projectionEnvelope = projection.envelope;
        if (!projection.accept) {
          if (projection.resync) handle?.retry({ resetCursor: true });
          return;
        }
        if (projection.status) {
          setSession((current) =>
            current?.id === sessionId ? { ...current, status: projection.status! } : current,
          );
        }
        if (event === 'meta') {
          const record = asRecord(data);
          const sessionRecord = record ? asRecord(record.session) : null;
          if (!sessionRecord) return;
          const metaSession = normalizeSummary(sessionRecord as unknown as SessionSummary);
          const mergedMeta = mergeStreamSessionSummary(indexedBaseline, metaSession);
          indexedBaseline = mergedMeta;
          if (!openSettled) {
            setSessionOpen((current) =>
              advanceSessionOpen(current, 'restoring'),
            );
          }
          setSession((current) =>
            mergeStreamSessionSummary(current?.id === sessionId ? current : indexedBaseline, metaSession),
          );
          setSessionLoading(false);
          patchSessionSummary(hostId, sessionId, mergedMeta);
          return;
        }
        if (event === 'snapshot') {
          const snapshot = readSnapshot(data);
          if (!snapshot) return;
          delivered = true;
          setSessionLoading(false);
          settleOpen('ready');
          const indexedSession = normalizeSummary(snapshot.session);
          const mergedSnapshot = mergeStreamSessionSummary(indexedBaseline, indexedSession);
          indexedBaseline = mergedSnapshot;
          setSession((current) =>
            mergeStreamSessionSummary(
              current?.id === sessionId ? current : indexedBaseline,
              indexedSession,
            ),
          );
          if (history.loaded) {
            itemBatcher.flush();
            store.refreshSnapshot(snapshot.turns);
          } else {
            itemBatcher.flush();
            store.reset(snapshot.turns);
            setHasServerOlder(snapshot.hasOlder);
          }
          if (snapshot.usage) setAcpUsage(snapshot.usage);
          markIndexedSessionRead(hostId, mergedSnapshot);
          patchSessionSummary(hostId, sessionId, {
            ...mergedSnapshot,
            lastTurnStatus: snapshot.turns.at(-1)?.status ?? null,
          });
          const runningTurn = latestRunningTurn(snapshot.turns);
          setRunningStarts(
            (current) =>
              new Map(current).set(
                key,
                normalizeTimestamp(runningTurn?.startedAt) ??
                  normalizeTimestamp(snapshot.session.updatedAt),
              ),
          );
          return;
        }
        if (event === 'patch') {
          const record = asRecord(data);
          const sessionRecord = record ? asRecord(record.session) : null;
          if (sessionRecord) {
            delivered = true;
            const patchedSession = normalizeSummary(sessionRecord as unknown as SessionSummary);
            const mergedPatch = mergeStreamSessionSummary(indexedBaseline, patchedSession);
            indexedBaseline = mergedPatch;
            setSession((current) =>
              mergeStreamSessionSummary(
                current?.id === sessionId ? current : indexedBaseline,
                patchedSession,
              ),
            );
            const patchedTurns =
              record && Array.isArray(record.turns)
                ? (record.turns as unknown[]).filter(isTurnRecord) as Turn[]
                : [];
            patchSessionSummary(hostId, sessionId, {
              ...mergedPatch,
              lastTurnStatus:
                patchedTurns.at(-1)?.status ?? mergedPatch.lastTurnStatus,
            });
          }
          if (record && Array.isArray(record.turns)) {
            itemBatcher.flush();
            for (const candidate of record.turns) {
              if (isTurnRecord(candidate)) store.applyTurn(candidate as Turn);
            }
          }
          setSessionLoading(false);
          settleOpen('ready');
          return;
        }
        if (event === 'turn') {
          itemBatcher.flush();
          const record = asRecord(data);
          const turn = readTurn(data);
          if (turn) {
            store.applyTurn(turn);
          }
          const turnId = record ? readString(record, 'turnId') : null;
          const turnStatus = record ? readString(record, 'status') : null;
          if (turnId && turnStatus) store.setTurnStatus(turnId, turnStatus);
          if (turn && isRunningStatus(turn.status) && turn.startedAt) {
            setRunningStarts(
              (current) =>
                new Map(current).set(
                  key,
                  normalizeTimestamp(turn.startedAt),
                ),
            );
          }
          if (turnStatus && !isRunningStatus(turnStatus)) {
            // Terminal turn: clear the running clock + send indicator even if
            // the trailing `status` event never arrives (cancel / drop).
            const terminalAllowed =
              !projectionEnvelope || !turnId || projectionBridge.canShowIdle(turnId);
            if (terminalAllowed) {
              setRunningStarts((current) =>
                current.get(key) == null ? current : new Map(current).set(key, null),
              );
              dispatchSendActivity(false, hostId, sessionId);
            }
          }
          if (indexedBaseline && turnStatus) {
            const activityAt =
              normalizeTimestamp(turn?.completedAt) ??
              normalizeTimestamp(turn?.startedAt) ??
              Date.now();
            const running = isRunningStatus(turnStatus);
            const waiting = /wait|approval|pending/i.test(turnStatus);
            const failed = /error|fail/i.test(turnStatus);
            const status = running
              ? waiting
                ? 'waiting'
                : 'running'
              : failed
                ? 'error'
                : 'idle';
            const updatedAt = Math.max(
              normalizeTimestamp(indexedBaseline.updatedAt) ?? 0,
              activityAt,
            );
            indexedBaseline = {
              ...indexedBaseline,
              status,
              updatedAt,
              lastTurnStatus: turnStatus,
            };
            patchSessionSummary(hostId, sessionId, indexedBaseline);
            setSession((current) =>
              current?.id === sessionId
                ? {
                    ...current,
                    status,
                    updatedAt,
                    lastTurnStatus: turnStatus,
                  }
                : current,
            );
          }
          return;
        }
        if (event === 'item') {
          const itemEvent = readItemEvent(data);
          if (!itemEvent) return;
          itemBatcher.enqueue(itemEvent.turnId, itemEvent.item);
          return;
        }
        if (event === 'status') {
          const status = readStatusEvent(data);
          if (!status) return;
          if (
            status.status === 'idle'
            && projectionEnvelope
            && !projectionBridge.canShowIdle(projectionEnvelope.turnId)
          ) {
            return;
          }
          setSession((current) =>
            current?.id === sessionId
              ? normalizeSessionOwnership({
                  ...current,
                  status: status.status,
                  externalBusy: status.externalBusy,
                  liveOwner: status.liveOwner,
                  externalActivity: status.externalActivity,
                })
              : current,
          );
          patchSessionStatus(hostId, sessionId, status.status);
          if (status.status !== 'running') {
            markUsageDirty();
            dispatchSendActivity(false, hostId, sessionId);
          }
          if (status.status === 'running') {
            const runningTurn = lastRunningTurnView(store.getStructure());
            setRunningStarts(
              (current) =>
                new Map(current).set(
                  key,
                  normalizeTimestamp(runningTurn?.startedAt) ??
                    current.get(key) ??
                    null,
                ),
            );
          }
          return;
        }
        if (event === 'session_event') {
          const phase = projectionEnvelope?.phase;
          const status = projection.status;
          if (status) {
            setSession((current) =>
              current?.id === sessionId ? { ...current, status } : current,
            );
            patchSessionStatus(hostId, sessionId, status);
            if (status !== 'running') {
              markUsageDirty();
            }
          }
          if (phase === 'idle' || phase === 'failed' || phase === 'canceled') {
            dispatchSendActivity(false, hostId, sessionId);
          }
          return;
        }
        if (event === 'usage') {
          const usage = readUsage(data);
          if (usage) setAcpUsage(usage);
          return;
        }
        if (event === 'config') {
          const options = readAcpConfigOptions(data);
          if (options) setAcpConfigOptions(options);
          return;
        }
        if (event === 'swarm_update') {
          const update = readAgySwarmUpdateEvent(data);
          if (!update) return;
          setSwarmEvent(update);
          setSwarmSnapshot((current) => applyAgySwarmUpdate(current, update));
          setSession((current) =>
            current?.id === sessionId ? { ...current, swarmSummary: update.summary } : current,
          );
          patchSessionSwarmSummary?.(hostId, sessionId, update.summary);
          return;
        }
        if (event === 'approval') {
          const approval = readApprovalEvent(data);
          if (!approval) return;
          setApprovals((current) => addApproval(current, approval));
          return;
        }
        if (event === 'request') {
          const approval = readPendingRequest(data);
          if (approval) setApprovals((current) => addApproval(current, approval));
          return;
        }
        if (event === 'request-state') {
          const requests = asRecord(data)?.requests;
          if (Array.isArray(requests)) {
            setApprovals(
              requests.flatMap((request) => {
                const approval = readPendingRequest(request);
                return approval ? [approval] : [];
              }),
            );
          }
          return;
        }
        if (event === 'request-invalidated') {
          const id = asRecord(data)?.id;
          setApprovals((current) =>
            current.filter((entry) => entry.approvalId !== id),
          );
          return;
        }
        if (event === 'error') {
          const record = asRecord(data);
          const message = record ? readString(record, 'message') : null;
          const detail = message ?? t('console.error.stream');
          if (settleOpen('failed', detail)) handle?.close();
          setError(detail);
          return;
        }
        if (event === 'warning') {
          const record = asRecord(data);
          const message = record ? readString(record, 'message') : null;
          if (message) setError(message);
        }
      },
    };
    const closeStream = () => {
      if (active) itemBatcher.flush();
      clearOpenTimeout();
      clearFallback();
      if (handle) {
        const closing = handle;
        handle = null;
        closing.close();
      }
      if (active) setStreamPhase('stopped');
    };

    const openStream = () => {
      if (!active || handle || isDocHidden()) return;
      if (!delivered) {
        setSessionLoading(true);
        startOpenTimeout();
      }
      setStreamPhase('connecting');
      handle = agyId
        ? connectAgyStream(hostId, agyId, streamCallbacks)
        : connectSessionStream(hostId, sessionId, streamCallbacks);

      if (!openSettled && !delivered) {
        clearFallback();
        // Fall back to REST transcript read if SSE delivers nothing within 8s.
        fallback = window.setTimeout(() => {
          if (!active || openSettled || delivered) return;
          void api
            .session(hostId, sessionId, { turns: 100, timeoutMs: 15_000 })
            .then((detail) => {
              if (!active || openSettled || delivered) return;
              setSession((current) =>
                mergeStreamSessionSummary(
                  current?.id === sessionId ? current : indexedBaseline,
                  detail.session,
                ),
              );
              itemBatcher.flush();
              store.reset(detail.turns);
              setHasServerOlder(detail.hasOlder === true);
              if (detail.usage) {
                const parsed = readUsage(detail.usage);
                if (parsed) setAcpUsage(parsed);
              }
              markIndexedSessionRead(hostId, normalizeSummary(detail.session));
              settleOpen('ready');
            })
            .catch((cause: unknown) => {
              if (!active || openSettled || delivered) return;
              const message = messageOf(cause, t('console.error.openSession'));
              settleOpen('failed', message);
              setError(message);
            });
        }, 8_000);
      }
    };

    const onVisibilityChange = () => {
      if (!active) return;
      if (isDocHidden()) {
        closeStream();
      } else {
        openStream();
      }
    };

    if (isDocHidden()) {
      clearOpenTimeout();
      setSessionLoading(false);
      setStreamPhase('stopped');
    } else {
      openStream();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      active = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      closeStream();
      itemBatcher.dispose();
      projectionBridge.dispose();
      history.close();
      markReadSession(key);
    };
  }, [streamRef?.key ?? null, streamRetryKey, userId]);

  // Terminal tabs own no SSE stream; keep their indexed summary fresh without
  // touching the transcript store.
  useEffect(() => {
    if (streamRef?.surface !== 'terminal') return;
    const indexed =
      tabSessionsByHost.get(streamRef.hostId)?.find(
        (entry) => entry.id === streamRef.sessionId,
      ) ?? null;
    if (indexed) setSession(indexed);
  }, [streamRef?.key ?? null, tabSessionsByHost]);

  // Claude has no structured send path. Only a verified local terminal may be
  // offered; an SSH Host, an unknown descriptor or a failed read stays closed.
  useEffect(() => {
    if (!selectedClaude || !selectedHostId) {
      setClaudeCapability(undefined);
      return;
    }
    const hostId = selectedHostId;
    let active = true;
    setClaudeCapability(undefined);
    void api
      .providerCapabilities(hostId)
      .then((result) => {
        if (!active) return;
        setClaudeCapability({
          hostId,
          descriptor:
            result.providers.find((entry) => entry.provider === 'claude-code') ??
            null,
        });
      })
      .catch(() => {
        if (active) setClaudeCapability({ hostId, descriptor: null });
      });
    return () => {
      active = false;
    };
  }, [selectedClaude, selectedHostId, claudeCapabilityReload]);

  const loadFullHistory = useCallback(async () => {
    await historyRef.current?.load();
  }, []);

  return {
    structure,
    streamPhase,
    streamAttempt,
    sessionOpen,
    approvals,
    acpUsage,
    trustedTps: projectionTps.trustedTps,
    acpConfigOptions,
    swarmEvent,
    swarmSnapshot,
    sessionLoading,
    hasServerOlder,
    loadingOlderHistory,
    loadFullHistory,
    claudeCapability,
    claudeDetail,
    claudeSetup,
    removeApproval: (approvalId) =>
      setApprovals((current) =>
        current.filter((entry) => entry.approvalId !== approvalId),
      ),
    reloadClaudeCapability: () => setClaudeCapabilityReload((key) => key + 1),
    setAcpConfigOptions,
    setClaudeSetup,
  };
}
