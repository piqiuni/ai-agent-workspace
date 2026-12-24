import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Bot, RefreshCw, Send, TerminalSquare } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../../theme/tokens';
import type {
  ComposeHostStatus,
  ComposeMode,
  ComposeProviderId,
  ComposeResultRef,
  ComposeState,
  ComposeWorkspaceVerificationState,
} from './types';

export interface ComposeViewProps {
  readonly state: ComposeState;
  readonly onBack: () => void;
  readonly onReconnect: () => void;
  readonly onRefresh: () => void;
  readonly onSelectMode: (mode: ComposeMode) => void;
  readonly onSelectHost: (hostId: string) => void;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onSelectProvider: (provider: ComposeProviderId) => void;
  readonly onSelectAssistant: (assistantId: string) => void;
  readonly onChangeModelId: (value: string) => void;
  readonly onChangePrompt: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCheckStatus: () => void;
  readonly onOpenResult: (ref: ComposeResultRef) => void;
  readonly onDismissPending: () => void;
}

export function ComposeView(props: ComposeViewProps) {
  const { state } = props;
  const { palette, copy } = useAppShell();

  const header = (
    <ScreenHeader
      title={copy.compose.title}
      subtitle={copy.common.gateway}
      backAction={{ label: copy.common.close, onPress: props.onBack }}
      right={
        <ActionButton
          label={copy.compose.refresh}
          icon={RefreshCw}
          compact
          variant="ghost"
          disabled={state.phase === 'submitting' || state.phase === 'loading'}
          onPress={props.onRefresh}
          testID="compose-refresh"
        />
      }
    />
  );

  if (state.phase === 'idle' || state.phase === 'loading') {
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        {header}
        <StateView kind="loading" title={copy.compose.loadingTitle} body={copy.compose.loadingBody} />
      </ScreenContainer>
    );
  }

  if (
    state.phase === 'permission-denied' ||
    state.phase === 'unsupported' ||
    state.phase === 'incompatible' ||
    state.phase === 'revoked' ||
    state.phase === 'auth-rejected' ||
    state.phase === 'timeout' ||
    state.phase === 'offline' ||
    state.phase === 'unknown' ||
    state.phase === 'error'
  ) {
    const info = phaseStateViewCopy(state.phase, copy);
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        {header}
        <StateView
          kind={info.kind}
          title={info.title}
          body={state.noticeCode === 'invalid' ? copy.compose.invalidNotice : info.body}
          action={
            info.reconnect ? (
              <ActionButton
                label={copy.compose.reconnect}
                icon={RefreshCw}
                compact
                variant="secondary"
                onPress={props.onReconnect}
                testID="compose-reconnect"
              />
            ) : info.retry ? (
              <ActionButton
                label={copy.compose.retry}
                icon={RefreshCw}
                compact
                variant="secondary"
                onPress={props.onRefresh}
                testID="compose-retry"
              />
            ) : undefined
          }
        />
      </ScreenContainer>
    );
  }

  if (state.phase === 'empty') {
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        {header}
        <StateView
          kind="empty"
          title={copy.compose.emptyTargetsTitle}
          body={copy.compose.emptyTargetsBody}
          action={
            <ActionButton
              label={copy.compose.refresh}
              icon={RefreshCw}
              compact
              variant="secondary"
              onPress={props.onRefresh}
            />
          }
        />
      </ScreenContainer>
    );
  }

  const selectedHost = state.hosts.find((entry) => entry.id === state.selectedHostId) ?? null;
  const hostWorkspaces = state.workspaces.filter((ws) => ws.hostId === state.selectedHostId);
  const selectedWorkspace =
    hostWorkspaces.find((entry) => entry.id === state.selectedWorkspaceId) ?? null;
  const selectedProviderCap =
    selectedHost?.providers.find((entry) => entry.id === state.selectedProvider) ?? null;
  const selectedAssistant =
    state.assistants.find((entry) => entry.id === state.selectedAssistantId) ?? null;

  const isLocked = state.phase === 'submitting' || state.pending !== null;
  const canCreateNow =
    !isLocked &&
    state.phase === 'ready' &&
    state.writeAccess.canCreate &&
    (state.mode === 'cli'
      ? Boolean(selectedWorkspace?.creatable && selectedProviderCap?.createSupport === 'supported')
      : Boolean(selectedAssistant?.available));

  const noticeText = noticeCopy(state.noticeCode, copy);

  return (
    <ScreenContainer edges={['top', 'bottom']}>
      {header}
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {state.truncated ? (
            <InlineNotice text={copy.compose.truncatedNotice} tone="warning" style={styles.notice} />
          ) : null}
          {!state.writeAccess.canCreate ? (
            <InlineNotice
              text={`${copy.compose.writePermissionDeniedTitle}: ${copy.compose.writePermissionDeniedBody}`}
              tone="warning"
              style={styles.notice}
            />
          ) : null}
          {state.phase === 'completed' && state.confirmedResult ? (
            <View style={styles.blockGap}>
              <InlineNotice text={copy.compose.createdOpening} tone="success" />
              <ActionButton
                label={copy.compose.openSession}
                icon={Send}
                compact
                onPress={() => props.onOpenResult(state.confirmedResult!)}
                testID="compose-open-result"
              />
            </View>
          ) : null}
          {state.pending && state.phase === 'outcome_unknown' ? (
            <View style={[styles.pendingCard, { borderColor: palette.warning }]}>
              <Text style={[styles.pendingTitle, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
                {copy.compose.outcomeUnknownTitle}
              </Text>
              <Text style={[styles.optionDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                {state.noticeCode === 'in-progress'
                  ? copy.compose.inProgressNotice
                  : copy.compose.outcomeUnknownBody}
              </Text>
              <View style={styles.pendingActions}>
                <ActionButton
                  label={copy.compose.checkStatus}
                  icon={RefreshCw}
                  compact
                  variant="secondary"
                  onPress={props.onCheckStatus}
                  testID="compose-check-status"
                />
                {state.pending.resultRef ? (
                  <ActionButton
                    label={copy.compose.openSession}
                    icon={Send}
                    compact
                    onPress={() => props.onOpenResult(state.pending!.resultRef!)}
                    testID="compose-open-pending-session"
                  />
                ) : null}
                <ActionButton
                  label={copy.compose.dismissPending}
                  compact
                  variant="ghost"
                  onPress={props.onDismissPending}
                  testID="compose-dismiss-pending"
                />
              </View>
            </View>
          ) : null}
          {noticeText ? (
            <InlineNotice
              text={noticeText}
              tone={state.noticeCode === 'rejected' || state.noticeCode === 'invalid' ? 'danger' : 'warning'}
              style={styles.notice}
            />
          ) : null}

          <SectionHeader title={copy.compose.mode} />
          <View style={styles.modeRow}>
            <ModeCard
              selected={state.mode === 'cli'}
              disabled={isLocked}
              icon={TerminalSquare}
              title={copy.compose.cli}
              body={copy.compose.cliBody}
              onPress={() => props.onSelectMode('cli')}
            />
            <ModeCard
              selected={state.mode === 'assistant'}
              disabled={isLocked}
              icon={Bot}
              title={copy.compose.assistant}
              body={copy.compose.assistantBody}
              onPress={() => props.onSelectMode('assistant')}
            />
          </View>

          {state.mode === 'cli' ? (
            <>
              <SectionHeader title={copy.compose.hostLabel} />
              <View style={styles.optionList}>
                {state.hosts.map((host) => {
                  const selected = host.id === state.selectedHostId;
                  return (
                    <Pressable
                      key={host.id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: isLocked }}
                      disabled={isLocked}
                      onPress={() => props.onSelectHost(host.id)}
                      style={[
                        styles.option,
                        {
                          backgroundColor: selected ? palette.accentSoft : palette.surface,
                          borderColor: selected ? palette.accent : palette.border,
                        },
                      ]}
                    >
                      <View style={styles.optionRow}>
                        <Text
                          style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
                          maxFontSizeMultiplier={1.7}
                        >
                          {host.label}
                        </Text>
                        <StatusPill
                          label={hostStatusLabel(host.status, copy)}
                          tone={host.status === 'online' ? 'success' : host.status === 'degraded' ? 'warning' : 'neutral'}
                        />
                      </View>
                    </Pressable>
                  );
                })}
              </View>

              <SectionHeader title={copy.compose.target} />
              {hostWorkspaces.length === 0 ? (
                <InlineNotice text={copy.compose.emptyWorkspaces} tone="warning" />
              ) : (
                <View style={styles.optionList}>
                  {hostWorkspaces.map((workspace) => {
                    const selected = workspace.id === state.selectedWorkspaceId;
                    return (
                      <Pressable
                        key={workspace.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: isLocked }}
                        disabled={isLocked}
                        onPress={() => props.onSelectWorkspace(workspace.id)}
                        style={[
                          styles.option,
                          {
                            backgroundColor: selected ? palette.accentSoft : palette.surface,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <View style={styles.optionRow}>
                          <Text
                            style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
                            maxFontSizeMultiplier={1.7}
                          >
                            {workspace.label}
                          </Text>
                          <StatusPill
                            label={workspaceStateLabel(workspace.verificationState, copy)}
                            tone={workspace.creatable ? 'success' : 'warning'}
                          />
                        </View>
                        {workspace.branchLabel ? (
                          <Text style={[styles.optionDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                            {workspace.branchLabel}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              )}

              {selectedHost ? (
                <>
                  <SectionHeader title={copy.compose.providerLabel} />
                  <View style={styles.providerRow}>
                    {selectedHost.providers.map((provider) => {
                      const selected = provider.id === state.selectedProvider;
                      const supportLabel =
                        provider.createSupport === 'supported'
                          ? copy.compose.providerSupported
                          : provider.createSupport === 'unsupported'
                            ? copy.compose.providerUnsupported
                            : copy.compose.providerUnknown;
                      return (
                        <Pressable
                          key={provider.id}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: isLocked }}
                          disabled={isLocked}
                          onPress={() => props.onSelectProvider(provider.id)}
                          style={[
                            styles.providerCard,
                            {
                              backgroundColor: selected ? palette.accentSoft : palette.surface,
                              borderColor: selected ? palette.accent : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
                            maxFontSizeMultiplier={1.7}
                          >
                            {providerLabel(provider.id, copy)}
                          </Text>
                          <StatusPill
                            label={supportLabel}
                            tone={provider.createSupport === 'supported' ? 'success' : provider.createSupport === 'unknown' ? 'warning' : 'neutral'}
                          />
                        </Pressable>
                      );
                    })}
                  </View>
                </>
              ) : null}
            </>
          ) : (
            <>
              <SectionHeader title={copy.compose.assistantLabel} />
              {state.assistants.length === 0 ? (
                <InlineNotice text={copy.compose.emptyAssistants} tone="warning" />
              ) : (
                <View style={styles.optionList}>
                  {state.assistants.map((entry) => {
                    const selected = entry.id === state.selectedAssistantId;
                    return (
                      <Pressable
                        key={entry.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: isLocked }}
                        disabled={isLocked}
                        onPress={() => props.onSelectAssistant(entry.id)}
                        style={[
                          styles.option,
                          {
                            backgroundColor: selected ? palette.accentSoft : palette.surface,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <View style={styles.optionRow}>
                          <Text
                            style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
                            maxFontSizeMultiplier={1.7}
                          >
                            {entry.name}
                          </Text>
                          <StatusPill
                            label={
                              !entry.available
                                ? copy.compose.assistantUnavailable
                                : entry.capability === 'chat-only'
                                  ? copy.compose.assistantChatOnly
                                  : copy.compose.assistantToolCapable
                            }
                            tone={!entry.available ? 'neutral' : entry.capability === 'chat-only' ? 'accent' : 'warning'}
                          />
                        </View>
                        <Text style={[styles.optionDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                          {entry.modelLabel}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </>
          )}

          <SectionHeader title={copy.compose.modelOptional} />
          <TextInput
            accessibilityLabel={copy.compose.modelOptional}
            value={state.modelId}
            editable={!isLocked}
            onChangeText={props.onChangeModelId}
            placeholder={copy.compose.modelPlaceholder}
            placeholderTextColor={palette.faint}
            selectionColor={palette.accent}
            style={[
              styles.modelInput,
              { backgroundColor: palette.surface, borderColor: palette.border, color: palette.text },
            ]}
          />

          <SectionHeader title={copy.compose.initialPromptOptional} />
          <TextInput
            accessibilityLabel={copy.compose.initialPromptOptional}
            value={state.prompt}
            editable={!isLocked}
            onChangeText={props.onChangePrompt}
            multiline
            textAlignVertical="top"
            placeholder={copy.compose.promptPlaceholder}
            placeholderTextColor={palette.faint}
            selectionColor={palette.accent}
            style={[
              styles.prompt,
              { backgroundColor: palette.surface, borderColor: palette.border, color: palette.text },
            ]}
          />

          <View style={styles.submitRow}>
            <ActionButton
              label={state.phase === 'submitting' ? copy.compose.creating : copy.compose.createSession}
              icon={Send}
              disabled={!canCreateNow}
              onPress={props.onSubmit}
              testID="compose-submit"
            />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </ScreenContainer>
  );
}

function ModeCard({
  selected,
  disabled,
  icon: Icon,
  title,
  body,
  onPress,
}: {
  selected: boolean;
  disabled: boolean;
  icon: typeof Bot;
  title: string;
  body: string;
  onPress: () => void;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      accessibilityLabel={`${title}. ${body}`}
      onPress={onPress}
      style={[
        styles.modeCard,
        {
          backgroundColor: selected ? palette.accentSoft : palette.surface,
          borderColor: selected ? palette.accent : palette.border,
        },
      ]}
    >
      <Icon color={selected ? palette.accentText : palette.muted} size={22} strokeWidth={2} />
      <Text style={[styles.modeTitle, { color: selected ? palette.accentText : palette.text }]} maxFontSizeMultiplier={1.7}>
        {title}
      </Text>
      <Text style={[styles.modeBody, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {body}
      </Text>
    </Pressable>
  );
}

function hostStatusLabel(status: ComposeHostStatus, copy: ReturnType<typeof useAppShell>['copy']): string {
  if (status === 'online') return copy.compose.hostOnline;
  if (status === 'offline') return copy.compose.hostOffline;
  if (status === 'degraded') return copy.compose.hostDegraded;
  return copy.compose.hostUnknown;
}

function workspaceStateLabel(
  state: ComposeWorkspaceVerificationState,
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (state === 'verified') return copy.compose.workspaceVerified;
  if (state === 'missing') return copy.compose.workspaceMissing;
  if (state === 'host_offline') return copy.compose.workspaceHostOffline;
  if (state === 'conflict') return copy.compose.workspaceConflict;
  return copy.compose.workspaceUnverified;
}

function providerLabel(id: ComposeProviderId, copy: ReturnType<typeof useAppShell>['copy']): string {
  if (id === 'claude') return copy.compose.providerClaude;
  if (id === 'agy') return copy.compose.providerAgy;
  return copy.compose.providerCodex;
}

function noticeCopy(
  code: ComposeState['noticeCode'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string | null {
  switch (code) {
    case 'draft-preserved':
      return copy.compose.draftPreservedNotice;
    case 'rejected':
      return copy.compose.rejectedNotice;
    case 'invalid':
      return copy.compose.invalidNotice;
    case 'operation-unavailable':
      return copy.compose.operationUnavailable;
    case 'journal-unavailable':
      return copy.compose.pendingJournalUnavailable;
    case 'target-not-creatable':
      return copy.compose.targetNotCreatableNotice;
    case 'provider-not-creatable':
      return copy.compose.providerNotCreatableNotice;
    case 'assistant-not-creatable':
      return copy.compose.assistantNotCreatableNotice;
    case 'in-progress':
      return copy.compose.inProgressNotice;
    default:
      return null;
  }
}

function phaseStateViewCopy(
  phase: ComposeState['phase'],
  copy: ReturnType<typeof useAppShell>['copy'],
): {
  readonly kind: 'offline' | 'error';
  readonly title: string;
  readonly body: string;
  readonly reconnect: boolean;
  readonly retry: boolean;
} {
  switch (phase) {
    case 'permission-denied':
      return { kind: 'error', title: copy.compose.permissionDeniedTitle, body: copy.compose.permissionDeniedBody, reconnect: false, retry: false };
    case 'unsupported':
      return { kind: 'error', title: copy.compose.unsupportedTitle, body: copy.compose.unsupportedBody, reconnect: false, retry: false };
    case 'incompatible':
      return { kind: 'error', title: copy.compose.incompatibleTitle, body: copy.compose.incompatibleBody, reconnect: false, retry: false };
    case 'revoked':
      return { kind: 'error', title: copy.compose.revokedTitle, body: copy.compose.revokedBody, reconnect: true, retry: false };
    case 'auth-rejected':
      return { kind: 'error', title: copy.compose.authRejectedTitle, body: copy.compose.authRejectedBody, reconnect: true, retry: false };
    case 'timeout':
      return { kind: 'error', title: copy.compose.timeoutTitle, body: copy.compose.timeoutBody, reconnect: false, retry: true };
    case 'offline':
      return { kind: 'offline', title: copy.compose.offlineTitle, body: copy.compose.offlineBody, reconnect: true, retry: true };
    case 'unknown':
      return { kind: 'error', title: copy.compose.unknownTitle, body: copy.compose.unknownBody, reconnect: false, retry: true };
    default:
      return { kind: 'error', title: copy.compose.errorTitle, body: copy.compose.errorBody, reconnect: true, retry: true };
  }
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxxl },
  notice: { marginTop: spacing.sm },
  blockGap: { marginTop: spacing.sm, gap: spacing.sm, alignItems: 'flex-start' },
  pendingCard: {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  pendingTitle: { fontSize: typeScale.bodySmall, lineHeight: 20, fontWeight: '700' },
  pendingActions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  optionList: { gap: spacing.sm },
  option: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    justifyContent: 'center',
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  optionLabel: { fontSize: typeScale.bodySmall, lineHeight: 20, fontWeight: '600' },
  optionDetail: { marginTop: spacing.xs, fontSize: typeScale.caption, lineHeight: 18 },
  modeRow: { flexDirection: 'row', gap: spacing.sm },
  modeCard: {
    flex: 1,
    minWidth: 0,
    minHeight: 120,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  modeTitle: { fontSize: typeScale.bodySmall, lineHeight: 20, fontWeight: '700' },
  modeBody: { fontSize: typeScale.caption, lineHeight: 18 },
  providerRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  providerCard: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.xs,
  },
  modelInput: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
  },
  prompt: {
    minHeight: 140,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    fontSize: typeScale.body,
    lineHeight: 24,
  },
  submitRow: { marginTop: spacing.xl, alignItems: 'flex-start' },
});
