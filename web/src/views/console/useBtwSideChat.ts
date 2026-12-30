import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  fetchHubStream,
  sideChatStreamPath,
  type ConversationSideChatRecord,
  type ProviderId,
  type SafeDirectModelExecutor,
  type SideChatDirectModelSelection,
  type SideChatExecutionMode,
  type SideChatStreamMessage,
} from '../../lib/api';
import {
  getEffectiveShortcutCombo,
  loadCustomShortcuts,
  matchesKeyCombo,
  subscribeCustomShortcuts,
} from '../../lib/customShortcuts';
import { isImeComposing, isSensitiveInputTarget } from '../../lib/shortcuts';
import { BtwSideChatPanel } from '../../components/BtwSideChatPanel';
import {
  buildAiErrorAnalyzePrompt,
  SOVREL_AI_ANALYZE_ERROR_EVENT,
  type AiErrorAnalyzeDetail,
} from '../../lib/aiErrorAnalyze';
import { useT } from '../../i18n/store';

export interface UseBtwSideChatOptions {
  parentConversationId: string | null;
  parentTitle: string;
  hostId: string | null;
  workspaceId?: string | null;
  provider?: ProviderId;
  enabled: boolean;
  modalOpen?: boolean;
}

function buildConversationParentKey(
  provider: ProviderId | undefined,
  hostId: string | null,
  rawId: string | null,
): string | null {
  if (!rawId) return null;
  if (rawId.startsWith('conversation:v1:') || rawId.startsWith('direct-model:') || rawId.startsWith('dm:') || rawId.startsWith('paseo:')) {
    return rawId;
  }
  if (!hostId || !provider) return null;
  const nativeId =
    provider === 'agy'
      ? rawId.replace(/^agy:/, '')
      : provider === 'claude-code'
        ? rawId.replace(/^claude:/, '')
        : rawId;
  return `conversation:v1:${JSON.stringify([provider, 'default', hostId, nativeId])}`;
}

export function useBtwSideChat({
  parentConversationId,
  parentTitle,
  hostId,
  workspaceId = null,
  provider,
  enabled,
  modalOpen = false,
}: UseBtwSideChatOptions) {
  const { locale } = useT();
  const resolvedParentId = buildConversationParentKey(provider, hostId, parentConversationId);
  const [open, setOpen] = useState(false);
  const [sideChat, setSideChat] = useState<ConversationSideChatRecord | null>(null);
  const [permission, setPermission] = useState<'readonly' | 'workspace-write'>('readonly');
  const [executionMode, setExecutionMode] = useState<SideChatExecutionMode | null>(null);
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [messages, setMessages] = useState<SideChatStreamMessage[]>([]);
  const [executors, setExecutors] = useState<SafeDirectModelExecutor[]>([]);
  const [selectedDirectModel, setSelectedDirectModel] = useState<SideChatDirectModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [keptPersistent, setKeptPersistent] = useState(false);
  const [error, setError] = useState('');
  const [combo, setCombo] = useState(() => getEffectiveShortcutCombo('btw-side-chat', loadCustomShortcuts()));
  const abortRef = useRef<AbortController | null>(null);
  const sideChatRef = useRef<ConversationSideChatRecord | null>(null);
  const permissionRef = useRef<'readonly' | 'workspace-write'>('readonly');
  const parentRef = useRef<string | null>(resolvedParentId);
  sideChatRef.current = sideChat;
  permissionRef.current = permission;
  parentRef.current = resolvedParentId;

  useEffect(() => subscribeCustomShortcuts((map) => {
    setCombo(getEffectiveShortcutCombo('btw-side-chat', map));
  }), []);

  const stopStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const discardCurrent = useCallback(async () => {
    stopStream();
    const current = sideChatRef.current;
    const parent = parentRef.current;
    sideChatRef.current = null;
    permissionRef.current = 'readonly';
    setSideChat(null);
    setPermission('readonly');
    setExecutionMode(null);
    setFallbackReason(null);
    setMessages([]);
    setRunning(false);
    setKeptPersistent(false);
    setError('');
    if (current && parent) {
      await api.closeConversationSideChat(parent, current.id).catch(() => undefined);
    }
  }, [stopStream]);

  useEffect(() => {
    if (open) {
      void api.sideChatExecutors().then((res) => setExecutors(res.endpoints)).catch(() => undefined);
    }
  }, [open]);

  // Reset ephemeral state when switching parent sessions.
  const lastParentRef = useRef<string | null>(resolvedParentId);
  useEffect(() => {
    if (lastParentRef.current !== resolvedParentId) {
      lastParentRef.current = resolvedParentId;
      stopStream();
      setOpen(false);
      setSideChat(null);
      permissionRef.current = 'readonly';
      setPermission('readonly');
      setExecutionMode(null);
      setFallbackReason(null);
      setMessages([]);
      setRunning(false);
      setKeptPersistent(false);
      setError('');
    }
  }, [resolvedParentId, stopStream]);

  useEffect(() => () => stopStream(), [stopStream]);

  const applySseEvent = useCallback((eventName: string, rawData: string) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }
    if (eventName === 'meta') {
      if (typeof payload.executionMode === 'string') {
        setExecutionMode(payload.executionMode as SideChatExecutionMode);
      }
      if ('fallbackReason' in payload) {
        setFallbackReason(typeof payload.fallbackReason === 'string' ? payload.fallbackReason : null);
      }
      if (Array.isArray(payload.messages)) {
        setMessages(payload.messages as SideChatStreamMessage[]);
      }
      setRunning(payload.status === 'running');
      return;
    }
    if (eventName === 'user_message' && payload.message && typeof payload.message === 'object') {
      const msg = payload.message as SideChatStreamMessage;
      setMessages((cur) => (cur.some((entry) => entry.id === msg.id) ? cur : [...cur, msg]));
      return;
    }
    if (eventName === 'assistant_delta') {
      const messageId = String(payload.messageId ?? '');
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!messageId || !delta) return;
      setMessages((cur) => {
        const idx = cur.findIndex((entry) => entry.id === messageId);
        if (idx === -1) {
          return [...cur, { id: messageId, role: 'assistant', text: delta, createdAt: Date.now(), status: 'streaming' }];
        }
        return cur.map((entry, i) => (i === idx ? { ...entry, text: entry.text + delta, status: 'streaming' } : entry));
      });
      return;
    }
    if (eventName === 'assistant_done') {
      const messageId = String(payload.messageId ?? '');
      const text = typeof payload.text === 'string' ? payload.text : '';
      const status = (payload.status as SideChatStreamMessage['status']) ?? 'done';
      setMessages((cur) => cur.map((entry) => (entry.id === messageId ? { ...entry, text, status } : entry)));
      return;
    }
    if (eventName === 'status') {
      setRunning(payload.status === 'running');
      return;
    }
    if (eventName === 'done') {
      setRunning(false);
      return;
    }
    if (eventName === 'error') {
      setRunning(false);
      setError(typeof payload.message === 'string' ? payload.message : 'stream failed');
    }
  }, []);

  const connectStream = useCallback((parentId: string, relationId: string) => {
    stopStream();
    const controller = new AbortController();
    abortRef.current = controller;
    void (async () => {
      try {
        const res = await fetchHubStream(sideChatStreamPath(parentId, relationId), {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep = buffer.indexOf('\n\n');
          while (sep >= 0) {
            const block = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) applySseEvent(eventName, dataLines.join('\n'));
            sep = buffer.indexOf('\n\n');
          }
        }
      } catch {
        /* aborted or closed cleanly */
      }
    })();
  }, [applySseEvent, stopStream]);

  const send = useCallback(async (
    question: string,
    overrideDirectModel?: SideChatDirectModelSelection | null,
    overridePermission?: 'readonly' | 'workspace-write',
  ) => {
    const trimmed = question.trim();
    if (!trimmed || !resolvedParentId) return;
    setBusy(true);
    setError('');
    try {
      const current = sideChatRef.current;
      const effectivePermission = overridePermission ?? permissionRef.current;
      if (!current) {
        setMessages([{ id: `local-${Date.now()}`, role: 'user', text: trimmed, createdAt: Date.now(), status: 'done' }]);
        const created = await api.createConversationSideChat({
          parentConversationId: resolvedParentId,
          workspaceId,
          storage: 'ephemeral',
          mode: 'auto',
          hostId,
          initialMessage: trimmed,
          directModel: overrideDirectModel ?? selectedDirectModel,
          permission: effectivePermission,
        });
        setSideChat(created.sideChat);
        sideChatRef.current = created.sideChat;
        permissionRef.current = created.sideChat.permission ?? effectivePermission;
        setPermission(permissionRef.current);
        setExecutionMode(created.sideChat.executionMode ?? (created.sideChat.forkKind === 'context' ? 'context_direct_model' : 'native'));
        setFallbackReason(created.sideChat.fallbackReason ?? null);
        setRunning(true);
        connectStream(resolvedParentId, created.sideChat.id);
      } else {
        setRunning(true);
        const res = await api.sendSideChatMessage(resolvedParentId, current.id, trimmed, {
          directModel: overrideDirectModel ?? selectedDirectModel,
        });
        setSideChat(res.sideChat);
        if (res.sideChat.executionMode) setExecutionMode(res.sideChat.executionMode);
        setFallbackReason(res.sideChat.fallbackReason ?? null);
      }
    } catch (cause) {
      setRunning(false);
      setError(cause instanceof ApiError ? cause.message : cause instanceof Error ? cause.message : 'failed');
    } finally {
      setBusy(false);
    }
  }, [connectStream, hostId, resolvedParentId, selectedDirectModel, workspaceId]);

  const trigger = useCallback((initialQuestion = '', nextPermission: 'readonly' | 'workspace-write' = 'readonly') => {
    if (!enabled || !resolvedParentId) return;
    permissionRef.current = nextPermission;
    setPermission(nextPermission);
    setOpen(true);
    setError('');
    const trimmed = initialQuestion.trim();
    if (trimmed) void send(trimmed, undefined, nextPermission);
  }, [enabled, resolvedParentId, send]);

  useEffect(() => {
    if (!enabled || !resolvedParentId || typeof window === 'undefined') return;
    const onAnalyze = (event: Event) => {
      const detail = (event as CustomEvent<AiErrorAnalyzeDetail>).detail;
      if (!detail?.errorMessage?.trim()) return;
      const prompt = buildAiErrorAnalyzePrompt(detail, locale);
      void (async () => {
        if (sideChatRef.current && permissionRef.current !== 'workspace-write') {
          await discardCurrent();
        }
        permissionRef.current = 'workspace-write';
        setPermission('workspace-write');
        setOpen(true);
        setError('');
        await send(prompt, undefined, 'workspace-write');
      })();
    };
    window.addEventListener(SOVREL_AI_ANALYZE_ERROR_EVENT, onAnalyze);
    return () => window.removeEventListener(SOVREL_AI_ANALYZE_ERROR_EVENT, onAnalyze);
  }, [discardCurrent, enabled, locale, resolvedParentId, send]);

  const close = useCallback(() => {
    setOpen(false);
    void discardCurrent();
  }, [discardCurrent]);

  const interrupt = useCallback(() => {
    const current = sideChatRef.current;
    if (!current || !resolvedParentId) return;
    void api.interruptSideChat(resolvedParentId, current.id).catch(() => undefined);
    setRunning(false);
  }, [resolvedParentId]);

  const keepPersistent = useCallback(() => {
    const current = sideChatRef.current;
    if (!current || !resolvedParentId) return;
    void api.saveConversationSideChat(resolvedParentId, current.id)
      .then((res) => { setSideChat(res.sideChat); setKeptPersistent(true); })
      .catch((cause) => setError(cause instanceof ApiError ? cause.message : 'failed'));
  }, [resolvedParentId]);

  const handleSelectDirectModel = useCallback((next: SideChatDirectModelSelection | null) => {
    setSelectedDirectModel(next);
    if (sideChatRef.current) {
      void discardCurrent();
    }
  }, [discardCurrent]);

  useEffect(() => {
    if (!enabled || !resolvedParentId || modalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event) || isSensitiveInputTarget(event.target)) return;
      if (matchesKeyCombo(event, combo)) {
        event.preventDefault();
        if (open) close();
        else trigger('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [close, combo, enabled, modalOpen, open, resolvedParentId, trigger]);

  const panel = open
    ? createElement(BtwSideChatPanel, {
        open,
        parentTitle,
        sideChat,
        permission,
        executionMode,
        fallbackReason,
        messages,
        executors,
        selectedDirectModel,
        busy,
        running,
        keptPersistent,
        error,
        onSelectDirectModel: handleSelectDirectModel,
        onSend: (q: string) => void send(q),
        onInterrupt: interrupt,
        onKeepPersistent: keepPersistent,
        onClose: close,
      })
    : null;

  return { open, trigger, close, panel };
}
