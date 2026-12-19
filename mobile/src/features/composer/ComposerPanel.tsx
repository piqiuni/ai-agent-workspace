import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  ChevronDown,
  Mic,
  Paperclip,
  RefreshCw,
  Send,
  Square,
  X,
} from 'lucide-react-native';
import {
  ActionButton,
  IconButton,
  InlineNotice,
  ProviderBadge,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import { ComposerAttachmentSheet, ComposerAttachmentStrip } from './ComposerAttachments';
import { ComposerOptionsSheet } from './ComposerOptionsSheet';
import type { ComposerController } from './composerController';
import { composerNotices, type ComposerNoticeView } from './composerMessages';
import { COMPOSER_KEYBOARD_CONTRACT } from './keyboardContract';
import type { ComposerState } from './types';

export function ComposerPanel({
  controller,
  state,
  onOpenNewTask,
}: {
  readonly controller: ComposerController | null;
  readonly state: ComposerState;
  readonly onOpenNewTask?: () => void;
}) {
  const { palette, copy } = useAppShell();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [confirmInterrupt, setConfirmInterrupt] = useState(false);
  const snapshot = state.snapshot;
  const operation = state.operation;
  const pending = operation.state === 'submitting' || operation.state === 'awaiting_receipt';
  const unknown = state.unknownOperationIds.length > 0 || operation.state === 'outcome_unknown';
  const online = state.phase === 'ready';
  const loading = !snapshot && (state.phase === 'idle' || state.phase === 'loading');
  const locked = pending || unknown;
  const voiceActive =
    state.voice.status === 'starting' ||
    state.voice.status === 'recording' ||
    state.voice.status === 'transcribing';
  const readyAttachments = state.attachments.filter((entry) => entry.uploadState === 'ready');
  const attachmentsBlocked = state.attachments.some((entry) => entry.uploadState !== 'ready');
  const running = snapshot?.sessionState === 'running';
  const interruptAccepted =
    operation.kind === 'interrupt' && operation.state === 'accepted';
  const canSend = Boolean(
    controller &&
      snapshot &&
      online &&
      !pending &&
      !unknown &&
      !voiceActive &&
      snapshot.capabilities.send === 'supported' &&
      snapshot.sessionState !== 'running' &&
      snapshot.sessionState !== 'waiting' &&
      snapshot.sessionState !== 'outcome-unknown' &&
      !attachmentsBlocked &&
      (state.draft.trim().length > 0 || readyAttachments.length > 0),
  );
  const canInterrupt = Boolean(
    controller &&
      snapshot &&
      online &&
      !pending &&
      !unknown &&
      !voiceActive &&
      !interruptAccepted &&
      snapshot.capabilities.interrupt === 'supported' &&
      running,
  );
  const canAttach = Boolean(
    controller &&
      snapshot &&
      online &&
      !pending &&
      !unknown &&
      !voiceActive &&
      snapshot.capabilities.attachments === 'supported' &&
      state.attachments.length < snapshot.limits.maxAttachments,
  );
  const canVoice = Boolean(
    controller &&
      snapshot &&
      online &&
      !pending &&
      !unknown &&
      snapshot.capabilities.voice === 'supported',
  );
  const canCancel = Boolean(
    controller && snapshot && pending && snapshot.capabilities.cancelPending === 'supported',
  );
  const optionsDisabled = !online || pending || unknown || !snapshot;
  const modelLabel =
    snapshot?.models.find((entry) => entry.id === state.selectedModelId)?.label ??
    snapshot?.modelLabel ??
    copy.sessionComposer.unavailable;
  const permissionLabel =
    snapshot?.permissions.find((entry) => entry.id === state.selectedPermissionId)?.label ??
    snapshot?.permissionLabel ??
    copy.sessionComposer.unavailable;
  const notices = composerNotices(copy, state);

  useEffect(() => {
    if (!canInterrupt) setConfirmInterrupt(false);
  }, [canInterrupt]);

  if (state.phase === 'disposed') return null;

  const voiceLabel =
    state.voice.status === 'recording'
      ? copy.sessionComposer.stopAndTranscribe
      : state.voice.status === 'starting'
        ? copy.sessionComposer.voiceStarting
        : state.voice.status === 'transcribing'
          ? copy.sessionComposer.voiceTranscribing
          : copy.sessionComposer.recordVoice;

  return (
    <SafeAreaView
      edges={COMPOSER_KEYBOARD_CONTRACT.safeAreaEdges}
      style={[styles.safe, { backgroundColor: palette.canvas }]}
      testID="composer-panel"
    >
      {notices.map((notice) => (
        <ComposerNoticeRow
          key={notice.id}
          notice={notice}
          action={
            notice.id === 'voice' && voiceActive ? (
              <ActionButton
                label={copy.sessionComposer.voiceCancel}
                icon={X}
                variant="secondary"
                compact
                onPress={() => controller?.cancelVoice()}
                testID="cancel-voice"
              />
            ) : notice.id === 'voice' && state.voice.status !== 'idle' ? (
              <ActionButton
                label={copy.sessionComposer.dismiss}
                compact
                onPress={() => controller?.dismissVoice()}
                testID="dismiss-voice"
              />
            ) : null
          }
        />
      ))}

      {unknown && onOpenNewTask ? (
        <View style={styles.unknownActions}>
          <ActionButton
            label={copy.sessionComposer.newTask}
            compact
            variant="secondary"
            onPress={onOpenNewTask}
            testID="unknown-new-task"
          />
        </View>
      ) : null}

      {snapshot ? (
        <View style={styles.contextRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${copy.sessionComposer.provider}: ${snapshot.providerLabel}`}
            accessibilityState={{ disabled: optionsDisabled }}
            disabled={optionsDisabled}
            onPress={() => setOptionsOpen(true)}
            style={[
              styles.contextPill,
              {
                backgroundColor: palette.surface,
                borderColor: palette.border,
                opacity: optionsDisabled ? 0.72 : 1,
              },
            ]}
          >
            <ProviderBadge provider={snapshot.provider} label={snapshot.providerLabel} />
            <ChevronDown color={palette.muted} size={16} strokeWidth={2} />
          </Pressable>
          <ContextPill
            accessibilityLabel={`${copy.sessionComposer.model}: ${modelLabel}`}
            text={modelLabel}
            disabled={optionsDisabled}
            onPress={() => setOptionsOpen(true)}
          />
          <ContextPill
            accessibilityLabel={`${copy.sessionComposer.permission}: ${permissionLabel}`}
            text={permissionLabel}
            disabled={optionsDisabled}
            onPress={() => setOptionsOpen(true)}
          />
        </View>
      ) : null}

      <ComposerAttachmentStrip
        attachments={state.attachments}
        locked={locked}
        onRemove={(uploadId) => controller?.removeAttachment(uploadId)}
        onShare={(uploadId) => void controller?.shareAttachment(uploadId)}
      />

      {confirmInterrupt && canInterrupt ? (
        <View
          style={[
            styles.confirmBox,
            { backgroundColor: palette.warningSoft, borderColor: palette.warning },
          ]}
        >
          <Text
            style={[styles.confirmTitle, { color: palette.text }]}
            maxFontSizeMultiplier={1.8}
          >
            {copy.sessionComposer.interruptConfirmTitle}
          </Text>
          <Text
            style={[styles.confirmBody, { color: palette.textSecondary }]}
            maxFontSizeMultiplier={1.8}
          >
            {copy.sessionComposer.interruptConfirmBody}
          </Text>
          <View style={styles.confirmActions}>
            <ActionButton
              label={copy.sessionComposer.keepRunning}
              variant="secondary"
              compact
              onPress={() => setConfirmInterrupt(false)}
              testID="keep-running"
            />
            <ActionButton
              label={copy.sessionComposer.confirmInterrupt}
              icon={Square}
              compact
              onPress={() => {
                setConfirmInterrupt(false);
                void controller?.interrupt();
              }}
              testID="confirm-interrupt"
            />
          </View>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator color={palette.accentText} size="small" />
          <Text
            style={[styles.loadingText, { color: palette.muted }]}
            maxFontSizeMultiplier={1.8}
          >
            {copy.sessionComposer.loading}
          </Text>
        </View>
      ) : (
        <View
          style={[
            styles.composer,
            { backgroundColor: palette.surface, borderColor: palette.borderStrong },
          ]}
        >
          <IconButton
            icon={Paperclip}
            label={copy.sessionComposer.attach}
            variant="plain"
            disabled={!canAttach}
            onPress={() => setAttachmentsOpen(true)}
          />
          <TextInput
            accessibilityLabel={copy.sessionComposer.placeholder}
            value={state.draft}
            onChangeText={(text) => controller?.setDraft(text)}
            editable={Boolean(snapshot) && !locked}
            multiline
            maxLength={snapshot?.limits.maxTextLength ?? 32_000}
            placeholder={copy.sessionComposer.placeholder}
            placeholderTextColor={palette.faint}
            selectionColor={palette.accent}
            style={[styles.input, { color: palette.text }]}
          />
          <IconButton
            icon={state.voice.status === 'recording' ? Square : Mic}
            label={voiceLabel}
            variant={state.voice.status === 'recording' ? 'accent' : 'plain'}
            disabled={
              voiceActive
                ? state.voice.status !== 'recording'
                : !canVoice
            }
            onPress={() =>
              state.voice.status === 'recording'
                ? void controller?.stopVoice()
                : void controller?.startVoice()
            }
          />
          <ComposerPrimaryAction
            controller={controller}
            state={state}
            pending={pending}
            canSend={canSend}
            canInterrupt={canInterrupt}
            canCancel={canCancel}
            interruptAccepted={interruptAccepted}
            running={Boolean(running)}
            onRequestInterrupt={() => setConfirmInterrupt(true)}
          />
        </View>
      )}

      <ComposerOptionsSheet
        visible={optionsOpen}
        snapshot={snapshot}
        selectedModelId={state.selectedModelId}
        selectedPermissionId={state.selectedPermissionId}
        disabled={optionsDisabled}
        onSelectModel={(modelId) => controller?.selectModel(modelId)}
        onSelectPermission={(permissionId) => controller?.selectPermission(permissionId)}
        onClose={() => setOptionsOpen(false)}
      />
      <ComposerAttachmentSheet
        visible={attachmentsOpen}
        snapshot={snapshot}
        onPickPhoto={() => void controller?.pickAttachments('image')}
        onPickFile={() => void controller?.pickAttachments('file')}
        onPickShared={() => void controller?.importSharedAttachments()}
        onClose={() => setAttachmentsOpen(false)}
      />
    </SafeAreaView>
  );
}

function ComposerPrimaryAction({
  controller,
  state,
  pending,
  canSend,
  canInterrupt,
  canCancel,
  interruptAccepted,
  running,
  onRequestInterrupt,
}: {
  readonly controller: ComposerController | null;
  readonly state: ComposerState;
  readonly pending: boolean;
  readonly canSend: boolean;
  readonly canInterrupt: boolean;
  readonly canCancel: boolean;
  readonly interruptAccepted: boolean;
  readonly running: boolean;
  readonly onRequestInterrupt: () => void;
}) {
  const { copy } = useAppShell();
  if (pending) {
    if (canCancel) {
      return (
        <ActionButton
          label={copy.sessionComposer.cancelRequest}
          icon={X}
          variant="secondary"
          compact
          onPress={() => void controller?.cancelPendingOperation()}
          testID="cancel-composer-operation"
        />
      );
    }
    return (
      <ActionButton
        label={
          state.operation.kind === 'interrupt'
            ? copy.sessionComposer.interrupting
            : copy.sessionComposer.sending
        }
        icon={state.operation.kind === 'interrupt' ? Square : Send}
        compact
        disabled
        onPress={() => undefined}
        testID="composer-operation-pending"
      />
    );
  }
  if (interruptAccepted) {
    return (
      <ActionButton
        label={copy.sessionComposer.refreshSession}
        icon={RefreshCw}
        variant="secondary"
        compact
        disabled={state.phase !== 'ready'}
        onPress={() => void controller?.refreshSession()}
        testID="refresh-session"
      />
    );
  }
  if (running) {
    return (
      <ActionButton
        label={copy.sessionComposer.interrupt}
        icon={Square}
        variant="secondary"
        compact
        disabled={!canInterrupt}
        onPress={onRequestInterrupt}
        testID="interrupt-turn"
      />
    );
  }
  return (
    <ActionButton
      label={copy.sessionComposer.send}
      icon={Send}
      compact
      disabled={!canSend}
      onPress={() => void controller?.send()}
      testID="send-message"
    />
  );
}

function ContextPill({
  accessibilityLabel,
  text,
  disabled,
  onPress,
}: {
  readonly accessibilityLabel: string;
  readonly text: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.contextPill,
        {
          backgroundColor: pressed ? palette.surfacePressed : palette.surface,
          borderColor: palette.border,
          opacity: disabled ? 0.72 : 1,
        },
      ]}
    >
      <Text
        style={[styles.contextText, { color: palette.textSecondary }]}
        maxFontSizeMultiplier={1.7}
      >
        {text}
      </Text>
      <ChevronDown color={palette.muted} size={16} strokeWidth={2} />
    </Pressable>
  );
}

function ComposerNoticeRow({
  notice,
  action,
}: {
  readonly notice: ComposerNoticeView;
  readonly action?: ReactNode;
}) {
  return (
    <View style={styles.noticeRow}>
      <InlineNotice text={notice.text} tone={notice.tone} style={styles.noticeFlex} />
      {action}
    </View>
  );
}

const styles = StyleSheet.create({
  safe: {
    paddingTop: spacing.xs,
    borderTopWidth: layout.hairline,
    borderTopColor: 'transparent',
  },
  noticeRow: {
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.xs,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
  },
  noticeFlex: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 180,
    minWidth: 0,
  },
  unknownActions: {
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.xs,
    alignItems: 'flex-start',
  },
  contextRow: {
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.xs,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
  },
  contextPill: {
    minHeight: 44,
    maxWidth: '100%',
    paddingHorizontal: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  contextText: {
    maxWidth: 170,
    fontSize: typeScale.caption,
    lineHeight: 17,
    fontWeight: '600',
    flexShrink: 1,
  },
  confirmBox: {
    marginHorizontal: spacing.sm,
    marginBottom: spacing.xs,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.xs,
  },
  confirmTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  confirmBody: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  confirmActions: {
    marginTop: spacing.xs,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  loadingRow: {
    minHeight: 60,
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  loadingText: {
    flex: 1,
    fontSize: typeScale.label,
    lineHeight: 19,
  },
  composer: {
    minHeight: 60,
    marginHorizontal: spacing.xs,
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.xxs,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: COMPOSER_KEYBOARD_CONTRACT.inputMinHeight,
    maxHeight: COMPOSER_KEYBOARD_CONTRACT.inputMaxHeight,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 22,
  },
});
