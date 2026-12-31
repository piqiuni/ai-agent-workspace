import * as React from 'react';
import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { ArrowUp, AtSign, LoaderCircle } from 'lucide-react';
import type {
  Host,
  HostProviderCapability,
  LogicalProject,
  ModelInfo,
  ProfileV1,
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
} from '../../lib/api';
import {
  insertPromptTemplateIntoDraft,
  type ContributedPromptTemplate,
} from '../../lib/pluginContributions';
import {
  CLI_PROVIDER_LABELS,
  CLI_PROVIDER_ORDER,
  modelsForProvider,
  resolveConcreteModel,
} from '../../lib/cliModelCatalog';
import { providerSelection } from '../../lib/providerSelection';
import {
  buildHostProviderAuthMap,
  resolveCliModelPickerStatus,
  useProviderAuthMatrix,
} from '../../lib/useProviderAuthMatrix';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import '../../i18n/quickWindowCatalogs';
import { ComposerInputHandoff } from '../../components/ComposerInputHandoff';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
  type ComposerModelProviderGroup,
} from '../../components/ComposerModelEffortPopover';
import {
  InputReusePopover,
  InputReuseTrigger,
} from '../../components/composer/InputReusePopover';
import { ComposerPickers, type ComposerPickersState } from '../../components/composer/ComposerPickers';
import { ComposerMentionChipBar } from '../../components/composer/ComposerMentionChipBar';
import {
  PromptTemplatesPopover,
  PromptTemplatesTrigger,
} from '../../components/composer/PromptTemplatesPopover';
import {
  ComposerVoiceBanner,
  ComposerVoiceTrigger,
  type ComposerVoicePttHandle,
} from '../../components/composer/ComposerVoicePtt';
import {
  QuickWindowDuplexVoice,
  type QuickWindowDuplexVoiceHandle,
} from '../../components/composer/QuickWindowDuplexVoice';
import type {
  QuickWindowRecentDirectory,
  QuickWindowWorkspaceItem,
} from '../../lib/api/quickWindow';
import {
  QuickWindowProjectPickerPopover,
  QuickWindowProjectPickerTrigger,
  folderBasename,
  formatQuickWindowTargetLabel,
} from './QuickWindowProjectPicker';
import {
  QuickWindowAttachmentStrip,
  QuickWindowScreenCaptureButton,
} from './QuickWindowScreenCaptureChip';
import {
  QUICK_WINDOW_PROVIDER_LABELS,
  type QuickWindowCaptureAttachment,
} from './types';

export type QuickWindowPopoverKind = 'none' | 'project' | 'model' | 'templates' | 'reuse';

export interface QuickWindowComposerBarProps {
  userId: string;
  mode: QuickWindowMode;
  targetHostId: string;
  selectedProject: QuickWindowProjectRef | null;
  selectedProvider: 'auto' | ProviderId;
  effectiveProvider: ProviderId | undefined;
  selectedProfileId: string;
  selectedModel: string;
  selectedEffort: string;
  models: readonly ModelInfo[];
  hostModels?: readonly ModelInfo[];
  modelsByProvider?: Partial<Record<ProviderId, readonly ModelInfo[]>>;
  pickers?: ComposerPickersState;
  capabilities?: readonly HostProviderCapability[];
  profiles: readonly ProfileV1[];
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  workspaces?: readonly QuickWindowWorkspaceItem[];
  recentDirectories?: readonly QuickWindowRecentDirectory[];
  bootstrapLoading?: boolean;
  activeTemplates: readonly ContributedPromptTemplate[];
  hasSelectedSession: boolean;
  expanded: boolean;
  historyOpen: boolean;
  openPopover: QuickWindowPopoverKind;
  message: string;
  attachments: readonly QuickWindowCaptureAttachment[];
  capturing: boolean;
  capability: HostProviderCapability | null;
  capabilitySettledHost: string;
  capabilityLoading: boolean;
  canSend: boolean;
  sending: boolean;
  warning: string;
  error: string;
  voice: ComposerVoicePttHandle;
  duplex?: QuickWindowDuplexVoiceHandle;
  messageRef: React.RefObject<HTMLTextAreaElement | null>;
  onOpenPopoverChange: (next: QuickWindowPopoverKind) => void;
  onSelectTemporary: () => void;
  onSelectProject: (ref: QuickWindowProjectRef) => void;
  onSelectProvider: (provider: 'auto' | ProviderId) => void;
  onSelectProfileId: (profileId: string) => void;
  onSelectModel: (model: string, defaultEffort?: string | null) => void;
  onSelectProviderModel?: (provider: ProviderId, model: string, defaultEffort?: string | null) => void;
  onResetModel: () => void;
  onChangeEffort: (effort: string) => void;
  onResetEffort: () => void;
  onMessageChange: (next: string, caret?: number) => void;
  onMessageKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onCaptureScreen: () => void;
  onRemoveAttachment: (id: string) => void;
  onSend: () => void;
}

export function QuickWindowComposerBar({
  userId,
  mode,
  targetHostId,
  selectedProject,
  selectedProvider,
  effectiveProvider,
  selectedProfileId,
  selectedModel,
  selectedEffort,
  models,
  hostModels,
  modelsByProvider,
  pickers,
  capabilities = [],
  profiles,
  hosts,
  logicalProjects,
  workspaces = [],
  recentDirectories = [],
  bootstrapLoading = false,
  activeTemplates,
  hasSelectedSession,
  expanded,
  historyOpen,
  openPopover,
  message,
  attachments,
  capturing,
  capability,
  capabilitySettledHost,
  capabilityLoading,
  canSend,
  sending,
  warning,
  error,
  voice,
  duplex,
  messageRef,
  onOpenPopoverChange,
  onSelectTemporary,
  onSelectProject,
  onSelectProvider,
  onSelectProfileId,
  onSelectModel,
  onSelectProviderModel,
  onResetModel,
  onChangeEffort,
  onResetEffort,
  onMessageChange,
  onMessageKeyDown,
  onCaptureScreen,
  onRemoveAttachment,
  onSend,
}: QuickWindowComposerBarProps) {
  const { t } = useT();
  const containerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (openPopover === 'none' && !pickers?.hasOpenPicker) return;
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        onOpenPopoverChange('none');
        pickers?.closePickers();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [openPopover, onOpenPopoverChange, pickers]);

  const togglePopover = (kind: Exclude<QuickWindowPopoverKind, 'none'>) => {
    pickers?.closePickers();
    onOpenPopoverChange(openPopover === kind ? 'none' : kind);
  };

  const matchedProjectName = selectedProject?.logicalProjectId
    ? logicalProjects.find((p) => p.id === selectedProject.logicalProjectId)?.name
    : undefined;
  const hostName = hosts.find((h) => h.id === targetHostId)?.name ?? targetHostId;
  const targetLabel = formatQuickWindowTargetLabel({
    mode,
    temporaryLabel: t('quickWindow.mode.temporaryBadge'),
    projectFallbackLabel: t('quickWindow.mode.project'),
    selectedProject,
    hosts,
    targetHostId,
    logicalProjects,
  });
  const providerLabel =
    selectedProvider === 'auto'
      ? effectiveProvider
        ? QUICK_WINDOW_PROVIDER_LABELS[effectiveProvider]
        : 'Auto'
      : QUICK_WINDOW_PROVIDER_LABELS[selectedProvider];

  const availableProfiles = profiles.filter((profile) => profile.providerId === effectiveProvider);

  const activeProviderForCatalog: ProviderId = effectiveProvider ?? 'codex';
  const targetHost = useMemo(
    () => hosts.find((h) => h.id === targetHostId) ?? null,
    [hosts, targetHostId],
  );
  const { matrix: authMatrix, refreshingKey: authRefreshingKey, refreshProvider } =
    useProviderAuthMatrix(Boolean(targetHostId));
  const hostAuthMap = useMemo(
    () => buildHostProviderAuthMap(authMatrix, targetHostId),
    [authMatrix, targetHostId],
  );
  const providerGroups = useMemo<ComposerModelProviderGroup[]>(
    () =>
      CLI_PROVIDER_ORDER.map((id) => {
        const selection = providerSelection(targetHost, id, capabilities);
        const cap = capabilities.find((c) => c.provider === id) ?? null;
        const disabledForHost = targetHost ? !selection.selectable : false;
        return {
          provider: id,
          label: CLI_PROVIDER_LABELS[id],
          enabled: !disabledForHost,
          reason: disabledForHost ? t('quickWindow.picker.providerDisabled') : null,
          authStatus: resolveCliModelPickerStatus(id, hostAuthMap?.[id], cap),
          models: modelsForProvider(id, hostModels ?? (id === 'codex' ? models : []), modelsByProvider),
        };
      }),
    [targetHost, capabilities, hostAuthMap, hostModels, modelsByProvider, models, t],
  );
  const activeCliStatus =
    providerGroups.find((g) => g.provider === (effectiveProvider ?? activeProviderForCatalog))
      ?.authStatus ?? null;
  const resolvedModel = useMemo(
    () =>
      resolveConcreteModel({
        provider: activeProviderForCatalog,
        modelOverride: selectedModel,
        hostModels: hostModels ?? (activeProviderForCatalog === 'codex' ? models : []),
        modelsByProvider,
      }),
    [activeProviderForCatalog, selectedModel, hostModels, modelsByProvider, models],
  );
  const effortOptions = useMemo(
    () => resolvedModel.entry?.supportedReasoningEfforts ?? [],
    [resolvedModel],
  );
  const displayModel = resolvedModel.displayName;
  const captureSupported = effectiveProvider === 'codex';

  const placeholder =
    !bootstrapLoading && !canSend && !targetHostId
      ? t('quickWindow.composer.disconnectedPlaceholder')
      : mode === 'project'
        ? t('quickWindow.composer.placeholderProject', {
            target:
              folderBasename(selectedProject?.cwd) ||
              matchedProjectName ||
              hostName ||
              targetHostId,
            provider: effectiveProvider ? QUICK_WINDOW_PROVIDER_LABELS[effectiveProvider] : 'Agent',
          })
        : t('quickWindow.composer.placeholderTemporary');

  return (
    <section
      ref={containerRef}
      className="quick-compose__editor"
      aria-label={t('dialog.quick.message')}
      data-qw-composer="true"
    >
      <div className="quick-window__popover-anchor" data-qw-popover-anchor="true">
        <QuickWindowProjectPickerPopover
          open={openPopover === 'project'}
          mode={mode}
          selectedHostId={targetHostId}
          selectedProject={selectedProject}
          selectedProvider={selectedProvider}
          hosts={hosts}
          logicalProjects={logicalProjects}
          workspaces={workspaces}
          recentDirectories={recentDirectories}
          onClose={() => onOpenPopoverChange('none')}
          onSelectTemporary={onSelectTemporary}
          onSelectProject={onSelectProject}
          onSelectProvider={onSelectProvider}
        />
        <ComposerModelEffortPopover
          open={openPopover === 'model'}
          models={models}
          providerGroups={providerGroups}
          activeProvider={effectiveProvider ?? activeProviderForCatalog}
          modelOverride={selectedModel}
          sessionModel={resolvedModel.id}
          effortOverride={selectedEffort}
          effortOptions={effortOptions}
          onSelectModel={(entry) => {
            onSelectModel(entry.id, entry.defaultReasoningEffort);
          }}
          onSelectProviderModel={(provider, entry) => {
            if (onSelectProviderModel) {
              onSelectProviderModel(provider, entry.id, entry.defaultReasoningEffort);
            } else {
              if (provider !== effectiveProvider) onSelectProvider(provider);
              onSelectModel(entry.id, entry.defaultReasoningEffort);
            }
          }}
          onResetModel={onResetModel}
          onChangeEffort={onChangeEffort}
          onResetEffort={onResetEffort}
          onRefreshCliStatus={targetHostId ? (p) => { void refreshProvider(targetHostId, p); } : undefined}
          refreshingCliStatus={Boolean(targetHostId && authRefreshingKey?.startsWith(`${targetHostId}:`))}
          onClose={() => onOpenPopoverChange('none')}
        />
        <InputReusePopover
          userId={userId}
          currentText={message}
          open={openPopover === 'reuse'}
          onClose={() => onOpenPopoverChange('none')}
          onInsertDraft={(prompt) => {
            onMessageChange(insertPromptTemplateIntoDraft(message, prompt));
            messageRef.current?.focus();
          }}
        />
        <PromptTemplatesPopover
          templates={activeTemplates}
          provider={effectiveProvider ?? null}
          open={openPopover === 'templates'}
          onClose={() => onOpenPopoverChange('none')}
          onInsertDraft={(prompt) => {
            onMessageChange(insertPromptTemplateIntoDraft(message, prompt));
            messageRef.current?.focus();
          }}
        />
        {pickers ? (
          <ComposerPickers pickers={pickers} cwd={selectedProject?.cwd ?? null} />
        ) : null}
      </div>

      <QuickWindowAttachmentStrip attachments={attachments} onRemove={onRemoveAttachment} />

      {pickers ? (
        <ComposerMentionChipBar
          citations={pickers.citations}
          workspaceMentions={pickers.workspaceMentions ?? []}
          automationChips={pickers.automationChips ?? []}
          onRemoveCitation={pickers.removeCitation}
          onRemoveWorkspaceMention={pickers.removeWorkspaceMention}
          onRemoveAutomationChip={pickers.removeAutomationChip}
        />
      ) : null}

      <textarea
        ref={messageRef}
        aria-label={t('dialog.quick.message')}
        placeholder={placeholder}
        value={message}
        onChange={(event) => onMessageChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
        onKeyDown={onMessageKeyDown}
        disabled={sending}
        rows={expanded ? 3 : 2}
      />

      {!bootstrapLoading && !targetHostId ? (
        <div className="quick-compose__notice" data-qw-disconnected-hint="true">
          {t('quickWindow.composer.autoDisconnectedHint')}
        </div>
      ) : null}
      {warning && !historyOpen ? <div className="quick-compose__notice">{warning}</div> : null}
      {targetHostId && capabilitySettledHost === targetHostId && !capabilityLoading && !canSend ? (
        <div className="quick-compose__notice">{t('dialog.quick.sendUnavailable')}</div>
      ) : null}
      {effectiveProvider ? (
        <ComposerInputHandoff
          descriptor={capability}
          draft={message}
          providerLabel={QUICK_WINDOW_PROVIDER_LABELS[effectiveProvider]}
        />
      ) : null}
      {error ? (
        <div className="quick-compose__error" role="alert">
          {error}
        </div>
      ) : null}

      <ComposerVoiceBanner
        state={voice.state}
        visible={voice.enabled}
        onAbort={voice.abort}
        onDismissError={voice.dismissError}
      />

      {duplex ? (
        <QuickWindowDuplexVoice
          settings={duplex.settings}
          vadState={duplex.vadState}
          disabled={!targetHostId || !canSend}
          error={duplex.error}
          onToggle={duplex.toggle}
          onInterruptTts={duplex.interruptTts}
          onDismissError={duplex.dismissError}
        />
      ) : null}

      <div className="quick-compose__toolbar quick-compose__toolbar--single-row" data-qw-toolbar="true">
        <div className="quick-compose__toolbar-left">
          <div className="quick-compose__chip-group" data-qw-chip-group="true">
          <QuickWindowProjectPickerTrigger
            mode={mode}
            targetLabel={targetLabel}
            providerLabel={providerLabel}
            open={openPopover === 'project'}
            onToggle={() => togglePopover('project')}
          />

          <ComposerModelEffortTrigger
            provider={effectiveProvider ?? activeProviderForCatalog}
            displayModel={displayModel}
            displayEffort={selectedEffort}
            cliStatus={activeCliStatus}
            open={openPopover === 'model'}
            disabled={sending}
            onToggle={() => togglePopover('model')}
          />
          </div>

          {!hasSelectedSession && availableProfiles.length > 0 ? (
            <select
              className="quick-window__profile-select"
              aria-label={t('dialog.newSession.profile')}
              value={selectedProfileId}
              onChange={(event) => onSelectProfileId(event.target.value)}
            >
              <option value="">{t('dialog.newSession.noProfile')}</option>
              {availableProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.displayName}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <span className="quick-compose__toolbar-sep" aria-hidden="true" />

        <div className="quick-compose__toolbar-right">
          <div className="quick-compose__icon-group" role="group" aria-label={t('quickWindow.composer.toolsGroup')}>
          {pickers ? (
            <button
              type="button"
              className={`icon-button${pickers.mentionOpen ? ' is-active' : ''}`}
              aria-label={t('composer.aria.mentionUnified')}
              title={t('composer.aria.mentionUnified')}
              aria-expanded={pickers.mentionOpen}
              disabled={!canSend || sending}
              onClick={() => {
                onOpenPopoverChange('none');
                pickers.toggleMentionPicker();
              }}
            >
              <AtSign size={14} aria-hidden="true" />
            </button>
          ) : null}
          <PromptTemplatesTrigger
            templates={activeTemplates}
            provider={effectiveProvider ?? null}
            disabled={!canSend || sending}
            open={openPopover === 'templates'}
            onToggle={() => togglePopover('templates')}
          />
          <InputReuseTrigger
            open={openPopover === 'reuse'}
            disabled={!canSend || sending}
            onToggle={() => togglePopover('reuse')}
          />
          <QuickWindowScreenCaptureButton
            supported={captureSupported}
            disabled={!targetHostId || !canSend || sending}
            capturing={capturing}
            onCapture={onCaptureScreen}
          />
          <ComposerVoiceTrigger
            state={voice.state}
            disabled={!targetHostId || !canSend || sending}
            visible={voice.enabled}
            onStart={voice.start}
            onStop={voice.stop}
            onAbort={voice.abort}
          />
          </div>
          <button
            className="button button--small button--accent quick-compose__send-btn"
            type="button"
            aria-label={t('dialog.quick.send')}
            title={t('dialog.quick.send')}
            disabled={!canSend || sending || (!message.trim() && attachments.length === 0)}
            onClick={onSend}
          >
            {sending ? (
              <LoaderCircle className="quick-compose__spinner" size={15} aria-hidden="true" />
            ) : (
              <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
            )}
            <span className="sr-only">{t('dialog.quick.send')}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
