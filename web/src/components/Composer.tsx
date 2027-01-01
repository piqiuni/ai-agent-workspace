import * as React from 'react';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowRight, CircleStop, Link2, Send, X } from 'lucide-react';
import { api, ApiError, type AcpUsage, type CrossAgentHandoffResponse, type ProviderId } from '../lib/api';
import { loadShortcutPrefs, shouldSendComposerMessage, subscribeShortcutPrefs } from '../lib/shortcuts';
import { desktopBridge } from '../lib/desktop';
import { readComposerDraft, writeComposerDraft } from '../lib/composerDraft';
import { shortId } from '../lib/format';
import { isNativeSlashCommandCandidate, parseBtwSlashCommand } from '../lib/inputSemantics';
import { mentionSendError } from '../lib/mentions';
import { beginOptimisticSend, cancelOptimisticSend, markOptimisticSendStreaming } from '../lib/optimisticSend';
import { resolveAgyConversationId, resolveEffectiveSessionProvider } from '../lib/sessionStream';
import { composerImageInputAllowed, composerImageInputBlockReason } from '../lib/providerCapability';
import { insertPromptTemplateIntoDraft, usePluginEcosystem, type ContributedPromptTemplate } from '../lib/pluginContributions';
import { recordDeliveredInputForUser } from '../lib/inputReuse/store';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { useT } from '../i18n/store';
import { ComposerInputHandoff } from './ComposerInputHandoff';
import { HandoffNoticeBanner, resolveComposerInputState, useHostProviderCapabilities } from './HandoffProviderBar';
import { ComposerContextIndicator } from './ComposerContextIndicator';
import { PromptTemplatesPopover, PromptTemplatesTrigger } from './composer/PromptTemplatesPopover';
import { InputReusePopover, InputReuseTrigger } from './composer/InputReusePopover';
import { useComposerMarkdownEditing } from './composer/ComposerMarkdownTools';
import { buildComposerProviderGroups, ComposerMenuChips, ComposerMenus, useComposerMenus } from './composer/ComposerMenus';
import { ComposerAttachmentsList, ComposerPickers, useComposerPickers } from './composer/ComposerPickers';
import { buildComposerMessageContext, ComposerMentionChipBar } from './composer/ComposerMentionChipBar';
import { serializeAutomationContextForPrompt } from './composer/AutomationMentionChips';
import { ComposerImageAttachButton, ComposerImageFileInput } from './composer/ComposerImageControls';
import { ComposerVoiceBanner, ComposerVoiceTrigger, useComposerVoicePtt } from './composer/ComposerVoicePtt';
import { IconButton } from './ui';
import { ComposerProjectContext } from './composer/ComposerProjectContext';
import { noteGoalSent } from '../lib/goalMode';
import { applyMarkdownListAutoIndent } from '../lib/composerMarkdownEdit';
import { AiErrorAnalyzeButton } from './AiErrorAnalyzeButton';
import {
  buildHostProviderAuthMap,
  useProviderAuthMatrix,
} from '../lib/useProviderAuthMatrix';
import type { ProjectContextSelection } from '../lib/api/projectContext';

import { usePendingMessages, type PendingMessage } from './composer/usePendingMessages';
import { composerAttachmentState, composerImageAccept, useComposerImageAttachments } from './composer/composerAttachments';
import { AgentMessageDialog } from './composer/AgentMessageDialog';
export interface ComposerProps {
  userId?: string | null; hostId: string | null;
  sessionId: string | null;
  running: boolean;
  activeTurnId: string | null;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  usage?: AcpUsage | null;
  hasHistory?: boolean;
  cwd?: string | null;
  provider?: 'codex' | 'agy' | 'claude-code';
  agyConversationId?: string | null;
  onNativeTerminalHandoff?: (draft: string) => void;
  onExternalBusy?: (message: string) => void;
  onHandoffComplete?: (result: CrossAgentHandoffResponse) => void;
  onTriggerBtw?: (initialQuestion: string) => void;
  promptTemplates?: readonly ContributedPromptTemplate[];
}

export function Composer(props: ComposerProps) {
  return <ScopedComposer key={JSON.stringify([props.userId, props.hostId, props.sessionId])} {...props} />;
}

function ScopedComposer({
  userId, hostId, sessionId, running, activeTurnId, sessionModel, sessionEffort, usage = null, hasHistory = false, cwd,
  provider, agyConversationId, onNativeTerminalHandoff, onExternalBusy, onHandoffComplete, onTriggerBtw, promptTemplates,
}: ComposerProps) {
  const { locale, t } = useT();
  const [text, setText] = useState(() => hostId && sessionId
    ? readComposerDraft(desktopBridge.storage, hostId, sessionId, userId)?.text ?? '' : '');
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const textRef = useRef(text);
  textRef.current = text;
  const [projectContext, setProjectContext] = useState<ProjectContextSelection | null>(null);
  const [pending, storePending] = usePendingMessages(userId, hostId, sessionId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmInterrupt, setConfirmInterrupt] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [reuseOpen, setReuseOpen] = useState(false);
  const [sendKeyMode, setSendKeyMode] = useState(() => loadShortcutPrefs().sendKeyMode);
  useEffect(() => subscribeShortcutPrefs((next) => setSendKeyMode(next.sendKeyMode)), []);
  const ecosystem = usePluginEcosystem();
  const activeTemplates = promptTemplates ?? ecosystem.contributions.promptTemplates;
  const capabilitiesByProvider = useHostProviderCapabilities(hostId, sessionId);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const currentProvider: ProviderId = resolveEffectiveSessionProvider({ sessionId, provider });
  const resolvedAgyId = agyConversationId ?? resolveAgyConversationId(sessionId, null, currentProvider);
  const isAgy = currentProvider === 'agy';
  const isClaude = currentProvider === 'claude-code';
  const providerDisplayName = isAgy ? 'AGY' : isClaude ? 'Claude' : 'Codex';
  const hasSession = !!hostId && !!sessionId;
  const providerSyncKey = `${hostId ?? ''}:${sessionId ?? ''}:${currentProvider}`;
  const [handoffOverride, setHandoffOverride] = useState<{ key: string; provider: ProviderId } | null>(null);
  const targetProvider: ProviderId =
    handoffOverride?.key === providerSyncKey ? handoffOverride.provider : currentProvider;
  const setTargetProvider = (next: ProviderId) =>
    setHandoffOverride(next === currentProvider ? null : { key: providerSyncKey, provider: next });
  const targetIsAgy = targetProvider === 'agy';
  const {
    isCrossAgentHandoff, capability, disabled, canInterrupt,
    sendBlockReason, slashBlockReason, slashWarning: rawSlashWarning,
  } = resolveComposerInputState({
    hostId, hasSession, currentProvider, targetProvider, capabilitiesByProvider, text, error, t,
  });
  const imageInputAllowed = composerImageInputAllowed(capability);
  const imageInputBlockReason = composerImageInputBlockReason(capability, t);
  const {
    attachments,
    uploading,
    fileInputRef,
    attach,
    onPaste,
    clearAttachments,
    replaceAttachments,
    removeAttachment,
  } = useComposerImageAttachments({
    hostId,
    provider: targetProvider,
    allowed: imageInputAllowed,
    blockReason: imageInputBlockReason,
    disabled,
    setError,
    t,
  });
  const sendingBlocked = busy || uploading;
  const { attachmentsBlockReason, imageWarning } = composerAttachmentState({
    attachmentCount: attachments.length,
    isCrossAgentHandoff,
    imageInputAllowed,
    imageInputBlockReason,
    hasSession,
    sendBlockReason,
    t,
  });
  const btwQuestion = parseBtwSlashCommand(text);
  const isBtwDraft = btwQuestion !== null;
  const slashWarning = rawSlashWarning && isNativeSlashCommandCandidate(text) && !isBtwDraft ? rawSlashWarning : '';

  const persistText = (next: string) => {
    textRef.current = next;
    setText(next);
    if (hostId && sessionId) {
      writeComposerDraft(desktopBridge.storage, hostId, sessionId, next, Date.now(), userId);
    }
  };

  const menus = useComposerMenus({
    hostId, isAgy: targetIsAgy, provider: targetProvider,
    sessionModel: isCrossAgentHandoff ? null : sessionModel,
    sessionEffort: isCrossAgentHandoff ? null : sessionEffort, t,
  });
  const { matrix: authMatrix, refreshingKey: authRefreshingKey, refreshProvider } =
    useProviderAuthMatrix(Boolean(hostId));
  const hostProviderAuthMap = buildHostProviderAuthMap(authMatrix, hostId);
  const providerGroups = buildComposerProviderGroups({
    hostId, currentProvider, capabilitiesByProvider,
    providerAuthByProvider: hostProviderAuthMap,
    codexHostModels: menus.codexHostModels, modelsByProvider: menus.modelsByProvider,
    disabledReason: t('composer.draftOptions.missingCli'),
  });
  const activeCliStatus =
    providerGroups.find((g) => g.provider === targetProvider)?.authStatus ?? null;

  const pickers = useComposerPickers({
    hostId, sessionId, isAgy: targetIsAgy, provider: targetProvider, cwd, capability, text, persistText,
    onCloseMenus: () => { menus.closeMenu(); setTemplatesOpen(false); setReuseOpen(false); }, t,
  });

  const hideNativeHandoff = isBtwDraft || (pickers.suppressNativeHandoff?.(text) ?? false);

  const voice = useComposerVoicePtt({
    disabled,
    locale,
    resetKey: `${hostId ?? ''}:${sessionId ?? ''}`,
    optIn: true,
    onCommitDraft: (transcript) => {
      // WP13.4: speech recognition always lands in the draft and never auto-sends.
      const next = mergeVoiceTranscriptIntoDraft(textRef.current, transcript);
      persistText(next);
      inputRef.current?.focus();
    },
  });

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight, 180);
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > 180 ? 'auto' : 'hidden';
  }, [text]);

  const resetDraft = () => {
    persistText('');
    clearAttachments();
    setProjectContext(null);
    pickers.resetPickers();
  };

  const citationSendError = mentionSendError(pickers.citations.length, true, t);

  const deliver = async (message: PendingMessage, mode?: 'auto' | 'steer') => {
    if (!hostId || !sessionId) return;
    noteGoalSent(userId ?? '', hostId, sessionId, message.text);
    const outboundText = serializeAutomationContextForPrompt(message.text, message.automationChips);
    if (message.projectSelection && (targetProvider !== currentProvider || currentProvider !== 'codex')) {
      throw new Error(t('projectContext.unsupported'));
    }
    const msgContext = buildComposerMessageContext({
      citationSnapshotIds: message.citationSnapshotIds,
      workspaceMentions: message.workspaceMentions?.map((m) => ({ ...m, name: m.path })),
      projectSelection: message.projectSelection,
    });
    if (targetProvider !== currentProvider) {
      if (message.attachments.length > 0) {
        throw new Error(t('composer.block.handoffImages'));
      }
      const handoff = await api.handoffTurn(hostId, sessionId, {
        targetProvider,
        text: outboundText,
        model: menus.modelOverride || undefined,
        effort: menus.effortOverride || undefined,
        mode: targetProvider === 'agy' ? (menus.agyMode || undefined) : undefined,
        permission: menus.permission === 'default' ? undefined : menus.permission,
        cwd: cwd ?? undefined,
        ...(msgContext?.workspaceMentions ? { context: { workspaceMentions: msgContext.workspaceMentions } } : {}),
      });
      setTargetProvider(currentProvider);
      if (mounted.current) onHandoffComplete?.(handoff);
      return { ok: true, mode: 'start' };
    }
    if (isAgy && resolvedAgyId) {
      await api.agySend(hostId, resolvedAgyId, outboundText, {
        model: menus.modelOverride || undefined,
        effort: menus.effortOverride || undefined,
        mode: menus.agyMode || undefined,
        cwd: cwd ?? undefined,
        ...(message.attachments.length > 0 ? { images: message.attachments } : {}),
        ...(msgContext ? { context: msgContext } : {}),
      });
      return { ok: true, mode: 'start' };
    }
    return api.sendMessage(hostId, sessionId, {
      text: outboundText,
      images: message.attachments.length > 0 ? message.attachments : undefined,
      mode,
      model: menus.modelOverride || undefined,
      effort: menus.effortOverride || undefined,
      permission: menus.permission === 'default' ? undefined : menus.permission,
      context: msgContext,
    });
  };

  const triggerBtwIfMatched = (raw: string): boolean => {
    if (!onTriggerBtw || !hasSession) return false;
    const question = parseBtwSlashCommand(raw);
    if (question === null) return false;
    persistText('');
    pickers.clearFilePicker();
    setError('');
    onTriggerBtw(question);
    return true;
  };

  const queue = () => {
    if (triggerBtwIfMatched(text)) return;
    if (attachmentsBlockReason) { setError(attachmentsBlockReason); return; }
    if (!text.trim() || disabled || sendingBlocked) return;
    if (citationSendError) { setError(citationSendError); return; }
    if (slashBlockReason && isNativeSlashCommandCandidate(text) && !pickers.suppressSlashBlock?.(text)) { setError(slashBlockReason); return; }
    storePending([
      ...pending,
      {
        id: `pending-${Date.now()}-${pending.length}`, text, attachments, automationChips: pickers.automationChips,
        citationSnapshotIds: pickers.citations.map((entry) => entry.citation.snapshotId),
        workspaceMentions: (pickers.workspaceMentions ?? []).map((m) => ({ path: m.path, kind: m.kind })),
        projectSelection: projectContext ? { projectId: projectContext.projectId, selectionId: projectContext.id } : undefined,
      },
    ]);
    resetDraft();
    setError('');
  };

  const send = async () => {
    if (triggerBtwIfMatched(text)) return;
    if (attachmentsBlockReason) { setError(attachmentsBlockReason); return; }
    if (disabled || !text.trim() || sendingBlocked) return;
    if (citationSendError) { setError(citationSendError); return; }
    if (slashBlockReason && isNativeSlashCommandCandidate(text) && !pickers.suppressSlashBlock?.(text)) { setError(slashBlockReason); return; }
    if (running && !isCrossAgentHandoff) {
      if (isAgy || isClaude) {
        setError(t('composer.error.turnRunningInterruptHint'));
        if (canInterrupt) setConfirmInterrupt(true);
        return;
      }
      if (attachments.length > 0) {
        const message = {
          id: `steer-${Date.now()}-${pending.length}`, text, attachments, automationChips: pickers.automationChips,
          citationSnapshotIds: pickers.citations.map((entry) => entry.citation.snapshotId),
          workspaceMentions: (pickers.workspaceMentions ?? []).map((m) => ({ path: m.path, kind: m.kind })),
          projectSelection: projectContext ? { projectId: projectContext.projectId, selectionId: projectContext.id } : undefined,
        };
        storePending([...pending, message]);
        resetDraft();
        await steer(message);
        return;
      }
      queue();
      return;
    }

    setBusy(true);
    setError('');
    const draftCitations = pickers.citations; const draftWorkspace = pickers.workspaceMentions ?? []; const draftAutomation = pickers.automationChips ?? [];
    const optimisticId = hostId && sessionId ? beginOptimisticSend({ hostId, sessionId, text }) : null;
    resetDraft();
    const message = {
      id: `draft-${Date.now()}`, text, attachments, automationChips: draftAutomation,
      citationSnapshotIds: draftCitations.map((entry) => entry.citation.snapshotId),
      workspaceMentions: draftWorkspace.map((m) => ({ path: m.path, kind: m.kind })),
      projectSelection: projectContext ? { projectId: projectContext.projectId, selectionId: projectContext.id } : undefined,
    };
    try {
      const result = await deliver(message, 'auto');
      if (result?.mode === 'queue') {
        if (optimisticId) cancelOptimisticSend(optimisticId);
        storePending((current) => [...current, { ...message, queued: true }]);
      } else if (optimisticId) markOptimisticSendStreaming(optimisticId);
      if (userId) recordDeliveredInputForUser(userId, message.text, result);
    } catch (cause) {
      if (optimisticId) cancelOptimisticSend(optimisticId);
      if (!mounted.current || textRef.current) {
        storePending((current) => [...current, message]);
        if (!mounted.current) return;
      } else {
        persistText(text);
        replaceAttachments(attachments);
        setProjectContext(projectContext);
        pickers.restoreCitations(draftCitations); pickers.restoreWorkspaceMentions?.(draftWorkspace); pickers.restoreAutomationChips?.(draftAutomation);
      }
      if (cause instanceof ApiError && cause.code === 'image_input_unsupported') {
        setError(t('composer.error.imagesUnsupported'));
      } else if (cause instanceof ApiError && cause.code === 'session_busy_external') {
        const msg = t('composer.error.sessionBusyExternal');
        setError(msg);
        onExternalBusy?.(msg);
      } else setError(messageOf(cause, t('composer.error.send')));
    } finally { setBusy(false); }
  };

  const steer = async (message: PendingMessage) => {
    if (disabled || !hostId || !sessionId || busy) return;
    if (citationSendError) { setError(citationSendError); return; }
    if (slashBlockReason && isNativeSlashCommandCandidate(message.text) && !pickers.suppressSlashBlock?.(message.text)) { setError(slashBlockReason); return; }
    setBusy(true);
    setError('');
    try {
      const result = await deliver(message, 'steer'); if (userId) recordDeliveredInputForUser(userId, message.text, result);
      storePending((current) => current.filter((item) => item.id !== message.id));
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.code === 'image_input_unsupported'
          ? t('composer.error.imagesUnsupported')
          : messageOf(cause, t('composer.error.steer')),
      );
    }
    finally { setBusy(false); }
  };

  const interrupt = async () => {
    if (!canInterrupt || !hostId || !sessionId || busy) return;
    setBusy(true);
    setError('');
    try {
      if (isAgy && resolvedAgyId) await api.agyInterrupt(hostId, resolvedAgyId);
      else await api.interrupt(hostId, sessionId, activeTurnId ?? undefined);
      setConfirmInterrupt(false);
    } catch (cause) {
      setError(messageOf(cause, t('composer.error.interrupt')));
    } finally {
      setBusy(false);
    }
  };

  const markdownEditing = useComposerMarkdownEditing({
    text, disabled, sendKeyMode,
    blockPopovers: pickers.hasOpenPicker || templatesOpen || reuseOpen || menus.menu !== 'none',
    textareaRef: inputRef, persistText,
    onTextMutated: () => { if (error === slashBlockReason) setError(''); },
  });

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && voice.active) { event.preventDefault(); voice.abort(); return; }
    if (pickers.handleTextareaKeyDown(event) || markdownEditing.handleKeyDown(event)) return;
    if (shouldSendComposerMessage(event, sendKeyMode)) {
      event.preventDefault();
      if (triggerBtwIfMatched(text)) return;
      void send();
    }
  };

  return (
    <div
      className="composer-zone"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (voice.active) {
          event.preventDefault();
          voice.abort();
          return;
        }
        if (menus.menu === 'none' && !pickers.hasOpenPicker && !templatesOpen && !reuseOpen) return;
        event.preventDefault();
        menus.closeMenu();
        pickers.closePickers();
        setTemplatesOpen(false);
        setReuseOpen(false);
      }}
    >
      <div className="composer-track">
      <div className="composer-context">
      {pending.length > 0 ? (
        <div className="pending-list">
          {pending.map((message) => (
            <div className="pending-row" key={message.id}>
              <span className="pending-mark" aria-hidden="true" />
              <span className="pending-text" title={message.text}>
                {message.text}
              </span>
              {message.attachments.length > 0 ? (
                <span className="pending-note">
                  {t('composer.pending.images', { count: message.attachments.length })}
                </span>
              ) : null}
              {message.queued ? (
                <span className="pending-note">{t('composer.pending.queued')}</span>
              ) : (
                <button
                  type="button"
                  className="button button--small button--ghost pending-steer"
                  disabled={busy || disabled}
                  onClick={() => void steer(message)}
                >
                  <ArrowRight size={12} aria-hidden="true" />
                  {t('composer.pending.steer')}
                </button>
              )}
              <IconButton
                icon={X}
                label={
                  message.queued
                    ? t('composer.pending.hide')
                    : t('composer.pending.dismiss')
                }
                onClick={() =>
                  storePending(pending.filter((item) => item.id !== message.id))
                }
              />
            </div>
          ))}
        </div>
      ) : null}

      <ComposerAttachmentsList
        attachments={attachments}
        onRemove={removeAttachment}
      />

      <ComposerProjectContext hostId={hostId} sessionId={sessionId}
        enabled={currentProvider === 'codex' && targetProvider === currentProvider}
        selection={projectContext} onSelect={setProjectContext} />

      {confirmInterrupt ? (
        <div className="interrupt-confirm">
          <span>
            {t('composer.interrupt.confirm', {
              id: activeTurnId ? shortId(activeTurnId, 8) : t('composer.interrupt.current'),
            })}
          </span>
          <button
            type="button"
            className="button button--small"
            onClick={() => setConfirmInterrupt(false)}
          >
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={busy || !canInterrupt}
            onClick={() => void interrupt()}
          >
            {t('composer.action.interrupt')}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="composer-error">
          <span>{error}</span>
          <AiErrorAnalyzeButton errorMessage={error} source="composer" hostId={hostId} sessionId={sessionId} cwd={cwd} />
        </div>
      ) : null}

      {hasSession && sendBlockReason ? (
        <div className="composer-capability-warning">{sendBlockReason}</div>
      ) : null}

      {imageWarning ? <div className="composer-capability-warning">{imageWarning}</div> : null}

      {slashWarning && !hideNativeHandoff ? <div className="composer-capability-warning">{slashWarning}</div> : null}

      {hasSession && !hideNativeHandoff ? (
        <ComposerInputHandoff
          descriptor={capability}
          draft={text}
          providerLabel={providerDisplayName}
          onOpenTerminal={projectContext ? () => setError(t('projectContext.unsupported')) : onNativeTerminalHandoff}
        />
      ) : null}

      <ComposerVoiceBanner
        state={voice.state}
        visible={voice.enabled}
        onAbort={voice.abort}
        onDismissError={voice.dismissError}
      />

      </div>
      <ComposerPickers pickers={pickers} cwd={cwd} />
      <InputReusePopover userId={userId ?? null} currentText={textRef.current} open={reuseOpen} onClose={() => setReuseOpen(false)} onInsertDraft={(prompt) => { persistText(insertPromptTemplateIntoDraft(textRef.current, prompt)); inputRef.current?.focus(); }} />
      <PromptTemplatesPopover templates={activeTemplates} provider={currentProvider} open={templatesOpen} onClose={() => setTemplatesOpen(false)} onInsertDraft={(prompt) => { persistText(insertPromptTemplateIntoDraft(textRef.current, prompt)); inputRef.current?.focus(); }} />

      {hasSession ? (
        <HandoffNoticeBanner
          currentProvider={currentProvider}
          targetProvider={targetProvider}
          disabled={busy}
          onReset={() => setTargetProvider(currentProvider)}
        />
      ) : null}

      <div className="composer">
        <ComposerImageFileInput inputRef={fileInputRef} accept={composerImageAccept(targetProvider)} disabled={!imageInputAllowed || disabled || sendingBlocked} onChange={(event) => void attach(event.target.files)} />
        <ComposerMentionChipBar citations={pickers.citations} workspaceMentions={pickers.workspaceMentions ?? []} automationChips={pickers.automationChips ?? []} onRemoveCitation={pickers.removeCitation} onRemoveWorkspaceMention={pickers.removeWorkspaceMention} onRemoveAutomationChip={pickers.removeAutomationChip} />
        <textarea
          ref={inputRef}
          className="composer-input"
          value={text}
          rows={1}
          placeholder={
            !hasSession
              ? t('composer.placeholder.noSession')
              : disabled
                ? sendBlockReason ?? t('composer.placeholder.unavailable')
                : targetProvider === 'agy'
                  ? t('composer.placeholder.agy')
                  : targetProvider === 'claude-code'
                    ? t('composer.placeholder.claude')
                    : t('composer.placeholder.codex')
          }
          disabled={disabled}
          onPaste={onPaste}
          aria-label={t('composer.aria.message')}
          onFocus={() => { menus.closeMenu(); setTemplatesOpen(false); setReuseOpen(false); }}
          onChange={(event) => {
            const raw = event.target.value;
            const composing = (event.nativeEvent as InputEvent | undefined)?.isComposing === true;
            const auto = !composing
              ? applyMarkdownListAutoIndent(textRef.current, raw, event.target.selectionStart ?? raw.length)
              : null;
            const value = auto ? auto.text : raw;
            if (error === slashBlockReason) setError('');
            persistText(value);
            if (auto) {
              const target = event.target;
              window.requestAnimationFrame(() => {
                try { target.setSelectionRange(auto.selectionStart, auto.selectionEnd); } catch { /* ignore */ }
              });
            }
            pickers.syncPicker(value, auto ? auto.selectionStart : (event.target.selectionStart ?? value.length));
          }}
          onKeyDown={onKeyDown}
        />
        <div className="composer-tools">
          <div className="composer-options" onClickCapture={() => {
            pickers.closePickers(); setTemplatesOpen(false); setReuseOpen(false);
          }}>
            <ComposerMenuChips disabled={disabled} menus={menus} isCrossAgent={isCrossAgentHandoff} cliStatus={activeCliStatus} />
          </div>
          <div className="composer-utilities">
          <AgentMessageDialog defaultHostId={hostId} />
          <ComposerImageAttachButton label={imageInputBlockReason ?? t('composer.aria.attachImages')} disabled={!hasSession || !imageInputAllowed || disabled || sendingBlocked} onClick={() => fileInputRef.current?.click()} uploading={uploading} />
          <IconButton icon={Link2} label={t('composer.aria.reference')} aria-expanded={pickers.mentionOpen} aria-controls="composer-mention-picker" disabled={disabled} onClick={pickers.toggleMentionPicker} />
          <PromptTemplatesTrigger templates={activeTemplates} provider={targetProvider} disabled={disabled} open={templatesOpen} onToggle={() => { menus.closeMenu(); pickers.closePickers(); setReuseOpen(false); setTemplatesOpen((v) => !v); }} />
          <InputReuseTrigger open={reuseOpen} disabled={disabled} onToggle={() => { menus.closeMenu(); pickers.closePickers(); setTemplatesOpen(false); setReuseOpen((v) => !v); }} />
          <ComposerVoiceTrigger state={voice.state} disabled={disabled} visible={voice.enabled} onStart={voice.start} onStop={voice.stop} onAbort={voice.abort} />
          {onTriggerBtw ? (
            <button type="button" className="composer-btw-btn" data-testid="composer-btw-trigger" disabled={!hasSession} aria-label={t('composer.btw.aria')} title={t('composer.btw.title')} onClick={() => onTriggerBtw('')}>{t('composer.btw.trigger')}</button>
          ) : null}
          </div>
          <span className="composer-actions">
            <ComposerContextIndicator usage={isCrossAgentHandoff ? null : usage} model={menus.resolvedModelId} provider={targetProvider} telemetryUnavailable={hasHistory && !usage && !isCrossAgentHandoff} />
            {running ? (
              <>
                <IconButton icon={CircleStop} label={t('composer.aria.interrupt')} variant="danger" disabled={!canInterrupt || busy} onClick={() => setConfirmInterrupt(true)} />
                {isAgy || isClaude || isCrossAgentHandoff ? (
                  <IconButton icon={Send} label={t('composer.aria.waitTurn')} variant="accent" disabled={isBtwDraft && onTriggerBtw ? !hasSession : (disabled || sendingBlocked || !text.trim() || Boolean(attachmentsBlockReason))} onClick={() => void send()} />
                ) : (
                  <IconButton icon={Send} label={t('composer.aria.queueMessage')} variant="accent" disabled={isBtwDraft && onTriggerBtw ? !hasSession : (disabled || sendingBlocked || !text.trim() || Boolean(attachmentsBlockReason))} onClick={queue} />
                )}
              </>
            ) : (
              <IconButton icon={Send} label={t('composer.aria.sendMessage')} variant="accent" disabled={isBtwDraft && onTriggerBtw ? !hasSession : (disabled || sendingBlocked || !text.trim() || Boolean(attachmentsBlockReason))} onClick={() => void send()} />
            )}
          </span>
          <ComposerMenus menus={menus} sessionModel={isCrossAgentHandoff ? null : sessionModel} sessionEffort={isCrossAgentHandoff ? null : sessionEffort} providerGroups={providerGroups} activeProvider={targetProvider} onSelectProviderModel={(nextProvider, entry) => { menus.applyProviderSelection(nextProvider, entry); if (nextProvider !== targetProvider) setTargetProvider(nextProvider); }} onRefreshCliStatus={hostId ? (p) => { void refreshProvider(hostId, p); } : undefined} refreshingCliStatus={Boolean(hostId && authRefreshingKey?.startsWith(`${hostId}:`))} />
        </div>
      </div>
      </div>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
