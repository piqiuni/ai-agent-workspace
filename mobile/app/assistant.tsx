import { useEffect, useMemo, useState } from 'react';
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
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Bot, RefreshCw, Send, Square } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
  StatusPill,
} from '../src/components/common';
import { isSafeComposeId } from '../src/features/compose/composeValidation';
import { useGatewaySource } from '../src/features/connect';
import { buildDirectAssistantScreenModel } from '../src/features/models/assistantScreenModel';
import { useDirectAssistant } from '../src/features/models/useDirectAssistant';
import type {
  MobileModelAttemptState,
  MobileModelMessage,
} from '../src/features/models/types';
import { useAppShell } from '../src/state/AppShellContext';
import { createMobileOperationId } from '../src/shared/mobileOperationIds';
import { layout, radius, spacing, touchTarget, typeScale } from '../src/theme/tokens';

function activeState(state: MobileModelAttemptState): boolean {
  return state === 'queued' || state === 'in_flight';
}

export default function DirectAssistantScreen() {
  const router = useRouter();
  const { chatId: rawChatId } = useLocalSearchParams<{ chatId?: string }>();
  const handoffChatId =
    typeof rawChatId === 'string' && isSafeComposeId(rawChatId) ? rawChatId : null;
  const { palette, copy } = useAppShell();
  const source = useGatewaySource();
  const { state, controller } = useDirectAssistant();
  const [draft, setDraft] = useState('');
  const [operationUnavailable, setOperationUnavailable] = useState(false);
  const [pendingSubmission, setPendingSubmission] = useState<{
    readonly operationId: string;
    readonly content: string;
  } | null>(null);
  const models = useMemo(
    () =>
      state.catalog.models.filter(
        (model) => model.available && model.streaming === 'supported',
      ),
    [state.catalog.models],
  );
  const selectedModel =
    state.catalog.models.find((model) => model.key === state.selectedModelKey) ?? null;
  const attempt = state.attempt;
  const screen = buildDirectAssistantScreenModel({
    sourceMode: source.mode,
    sourceReason: source.mode === 'real-not-ready' ? source.reason : null,
    sourceErrorCode: source.mode === 'real-not-ready' ? source.error?.code ?? null : null,
    phase: state.phase,
    attemptState: attempt?.state ?? null,
    errorCode: state.errorCode,
    pendingOperation: state.pendingOperation !== null,
    hasSelectedModel: selectedModel !== null,
    draft,
  });
  const { busy, canSend } = screen;
  const guidance = screen.sourceGuidance ?? screen.terminalGuidance;
  const sourceBlocked = controller === null && guidance !== null;

  useEffect(() => {
    if (!pendingSubmission) return;
    if (state.confirmedSendOperationId !== pendingSubmission.operationId) return;
    if (draft === pendingSubmission.content) setDraft('');
    setPendingSubmission(null);
  }, [draft, pendingSubmission, state.confirmedSendOperationId]);

  if (sourceBlocked || screen.terminalGuidance !== null) {
    const guidanceKind =
      guidance === 'loading'
        ? 'loading'
        : guidance === 'offline'
          ? 'offline'
          : guidance === 'noGateway'
            ? 'empty'
            : 'error';
    const guidanceTitle =
      guidance === 'revoked'
        ? copy.models.revoked
        : guidance === 'authRejected'
          ? copy.models.authRejected
          : guidance === 'incompatible'
            ? copy.models.incompatible
            : guidance === 'permission'
              ? copy.work.permissionTitle
              : guidance === 'unsupported'
                ? copy.work.unsupportedTitle
                : guidance === 'unknown'
                  ? copy.common.sourceUnknownTitle
                  : guidance === 'offline'
                    ? copy.work.offlineTitle
                    : guidance === 'loading'
                      ? copy.work.loadingTitle
                      : guidance === 'noGateway'
                        ? copy.work.noGatewayTitle
                        : copy.models.unavailable;
    const guidanceBody =
      guidance === 'revoked'
        ? copy.models.revoked
        : guidance === 'authRejected'
          ? copy.models.authRejected
          : guidance === 'incompatible'
            ? copy.models.incompatible
            : guidance === 'permission'
              ? copy.work.permissionBody
              : guidance === 'unsupported'
                ? copy.work.unsupportedBody
                : guidance === 'unknown'
                  ? copy.common.sourceUnknownBody
                  : guidance === 'offline'
                    ? copy.work.offlineBody
                    : guidance === 'loading'
                      ? copy.work.loadingBody
                      : guidance === 'noGateway'
                        ? copy.work.noGatewayBody
                        : copy.models.unavailable;
    const reconnectable =
      guidance === 'offline' ||
      guidance === 'noGateway' ||
      guidance === 'unknown' ||
      guidance === 'error';
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        <ScreenHeader
          title={copy.models.title}
          subtitle={copy.models.subtitle}
          backAction={{ label: copy.common.back, onPress: () => router.back() }}
        />
        <StateView
          kind={guidanceKind}
          title={guidanceTitle}
          body={guidanceBody}
          action={
            reconnectable ? (
              <ActionButton
                label={copy.connect.retry}
                icon={RefreshCw}
                compact
                variant="secondary"
                onPress={() => router.push('/connect')}
                testID="reconnect-direct-assistant"
              />
            ) : undefined
          }
        />
      </ScreenContainer>
    );
  }

  const submit = async () => {
    if (!controller || !canSend) return;
    setOperationUnavailable(false);
    let operationId: string;
    try {
      operationId = createMobileOperationId();
    } catch {
      setOperationUnavailable(true);
      return;
    }
    setPendingSubmission({ operationId, content: draft });
    const sent = await controller.send({ operationId, content: draft });
    if (sent) {
      setDraft('');
      setPendingSubmission(null);
    }
  };

  const statusLabel = attempt
    ? attempt.state === 'completed'
      ? copy.models.completed
      : attempt.state === 'canceled'
        ? copy.models.canceled
        : activeState(attempt.state)
          ? copy.models.generating
          : attempt.state === 'outcome_unknown'
            ? copy.models.outcomeUnknown
            : copy.models.failed
    : null;

  return (
    <ScreenContainer edges={['top', 'bottom']}>
      <ScreenHeader
        title={copy.models.title}
        subtitle={copy.models.subtitle}
        backAction={{ label: copy.common.back, onPress: () => router.back() }}
      />

      {state.phase === 'idle' || state.phase === 'loading' ? (
        <StateView kind="loading" title={copy.models.title} body={copy.models.subtitle} />
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={10}
        >
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.selectorBlock}>
              <SectionHeader title={copy.models.assistant} />
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.choiceRow}
              >
                <ChoiceChip
                  label={copy.models.noAssistant}
                  selected={state.selectedAssistantId === null}
                  onPress={() => controller?.selectAssistant(null)}
                />
                {state.catalog.assistants.map((assistant) => (
                  <ChoiceChip
                    key={assistant.id}
                    label={assistant.displayName}
                    selected={state.selectedAssistantId === assistant.id}
                    onPress={() => controller?.selectAssistant(assistant.id)}
                  />
                ))}
              </ScrollView>
            </View>

            <View style={styles.selectorBlock}>
              <SectionHeader title={copy.models.model} />
              {models.length ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.choiceRow}
                >
                  {models.map((model) => (
                    <ChoiceChip
                      key={model.key}
                      label={model.displayName}
                      selected={state.selectedModelKey === model.key}
                      onPress={() => controller?.selectModel(model.key)}
                    />
                  ))}
                </ScrollView>
              ) : (
                <InlineNotice text={copy.models.noModel} tone="warning" style={styles.notice} />
              )}
            </View>

            {selectedModel ? (
              <View style={styles.capabilityRow}>
                <StatusPill label={copy.models.chatOnly} tone="accent" />
                {selectedModel.toolCalling === 'supported' ? (
                  <StatusPill label={copy.models.toolsAvailable} tone="neutral" />
                ) : null}
                {selectedModel.imageInput === 'supported' ? (
                  <StatusPill label={copy.models.visionSupported} tone="success" />
                ) : null}
              </View>
            ) : null}

            <Text style={[styles.privacy, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
              {copy.models.privacy}
            </Text>

            {source.mode === 'demo' ? (
              <InlineNotice text={copy.models.demo} tone="warning" style={styles.notice} />
            ) : null}
            {handoffChatId && state.chatId === null ? (
              <InlineNotice text={copy.compose.assistantHandoffNotice} tone="success" style={styles.notice} />
            ) : null}

            {controller !== null && screen.showRecovery ? (
              <View style={[styles.recovery, { borderColor: palette.warning }]}>
                <InlineNotice
                  text={
                    screen.recoveryNotice === 'inProgress'
                      ? copy.models.inProgress
                      : screen.recoveryNotice === 'outcomeUnknown'
                        ? copy.models.outcomeUnknown
                        : copy.models.offline
                  }
                  tone="warning"
                />
                <ActionButton
                  label={
                    screen.recoveryAction === 'checkStatus'
                      ? copy.models.checkStatus
                      : copy.models.resume
                  }
                  icon={RefreshCw}
                  compact
                  onPress={() => void controller?.resume()}
                  testID="resume-model-attempt"
                />
              </View>
            ) : null}

            {state.phase === 'recovering' ? (
              <StateView
                kind="loading"
                title={copy.models.resume}
                body={copy.models.offline}
              />
            ) : null}

            {operationUnavailable ? (
              <InlineNotice
                text={copy.models.operationUnavailable}
                tone="warning"
                style={styles.notice}
              />
            ) : null}

            {screen.errorNotice ? (
              <InlineNotice
                text={
                  screen.errorNotice === 'rejected'
                    ? copy.models.rejected
                    : screen.errorNotice === 'inProgress'
                      ? copy.models.inProgress
                      : screen.errorNotice === 'outcomeUnknown'
                        ? copy.models.outcomeUnknown
                      : screen.errorNotice === 'permission'
                        ? copy.work.permissionBody
                        : screen.errorNotice === 'unsupported'
                          ? copy.work.unsupportedBody
                          : screen.errorNotice === 'incompatible'
                            ? copy.models.incompatible
                            : screen.errorNotice === 'offline'
                              ? copy.work.offlineBody
                              : screen.errorNotice === 'unknown'
                                ? copy.common.sourceUnknownBody
                                : screen.errorNotice === 'unavailable'
                                  ? copy.models.unavailable
                                  : copy.models.invalid
                }
                tone="danger"
                style={styles.notice}
              />
            ) : null}

            {state.messages.length === 0 ? (
              <StateView
                kind="empty"
                title={copy.models.empty}
                body={copy.models.placeholder}
              />
            ) : (
              <View style={styles.transcript}>
                {state.messages.map((message) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    attemptState={attempt?.state ?? null}
                    statusLabel={
                      message.attemptId === attempt?.attemptId ? statusLabel : null
                    }
                    usageLabel={
                      message.attemptId === attempt?.attemptId && attempt?.usage
                        ? copy.models.usage
                            .replace(
                              '{input}',
                              attempt.usage.inputTokens === null
                                ? '—'
                                : String(attempt.usage.inputTokens),
                            )
                            .replace(
                              '{output}',
                              attempt.usage.outputTokens === null
                                ? '—'
                                : String(attempt.usage.outputTokens),
                            )
                        : null
                    }
                  />
                ))}
              </View>
            )}
          </ScrollView>

          <SafeAreaView
            edges={['bottom']}
            style={[styles.composerSafe, { backgroundColor: palette.canvas }]}
          >
            <View
              style={[
                styles.composer,
                { backgroundColor: palette.surface, borderColor: palette.borderStrong },
              ]}
            >
              <TextInput
                accessibilityLabel={copy.models.placeholder}
                value={draft}
                onChangeText={setDraft}
                editable={screen.editable}
                multiline
                maxLength={64_000}
                placeholder={copy.models.placeholder}
                placeholderTextColor={palette.faint}
                selectionColor={palette.accent}
                style={[styles.input, { color: palette.text }]}
              />
              {busy && state.phase !== 'offline' && state.phase !== 'recovering' ? (
                <ActionButton
                  label={state.cancelRequested ? copy.models.stopping : copy.models.stop}
                  icon={Square}
                  compact
                  disabled={state.cancelRequested}
                  onPress={() => void controller?.cancel()}
                  testID="stop-direct-assistant"
                />
              ) : (
                <ActionButton
                  label={copy.models.send}
                  icon={Send}
                  compact
                  disabled={!canSend}
                  onPress={() => void submit()}
                  testID="send-direct-assistant"
                />
              )}
            </View>
          </SafeAreaView>
        </KeyboardAvoidingView>
      )}
    </ScreenContainer>
  );
}

function ChoiceChip({
  label,
  selected,
  onPress,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        {
          backgroundColor: selected
            ? palette.accentSoft
            : pressed
              ? palette.surfacePressed
              : palette.surface,
          borderColor: selected ? palette.accent : palette.border,
        },
      ]}
    >
      <Text
        style={[
          styles.choiceLabel,
          { color: selected ? palette.accentText : palette.textSecondary },
        ]}
        maxFontSizeMultiplier={1.8}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function MessageBubble({
  message,
  attemptState,
  statusLabel,
  usageLabel,
}: {
  readonly message: MobileModelMessage;
  readonly attemptState: MobileModelAttemptState | null;
  readonly statusLabel: string | null;
  readonly usageLabel: string | null;
}) {
  const { palette, copy } = useAppShell();
  const user = message.role === 'user';
  return (
    <View
      style={[
        styles.message,
        {
          backgroundColor: user ? palette.userBubble : palette.surface,
          borderColor: user ? palette.borderStrong : palette.border,
        },
      ]}
    >
      <View style={styles.messageHeader}>
        <View style={styles.messageIdentity}>
          {user ? null : <Bot color={palette.accentText} size={17} strokeWidth={2} />}
          <Text
            style={[styles.author, { color: user ? palette.accentText : palette.text }]}
            maxFontSizeMultiplier={1.8}
          >
            {user ? copy.models.you : copy.models.assistant}
          </Text>
        </View>
        {statusLabel ? (
          <StatusPill
            label={statusLabel}
            tone={
              attemptState === 'completed'
                ? 'success'
                : attemptState === 'outcome_unknown' ||
                    attemptState === 'failed_upstream' ||
                    attemptState === 'failed_before_dispatch'
                  ? 'danger'
                  : attemptState === 'canceled'
                    ? 'neutral'
                    : 'accent'
            }
          />
        ) : null}
      </View>
      {message.reasoning ? (
        <View style={[styles.reasoning, { borderColor: palette.border }]}>
          <Text
            style={[styles.reasoningLabel, { color: palette.muted }]}
            maxFontSizeMultiplier={1.7}
          >
            {copy.models.thinking}
          </Text>
          <Text
            style={[styles.reasoningText, { color: palette.textSecondary }]}
            maxFontSizeMultiplier={1.9}
          >
            {message.reasoning}
          </Text>
        </View>
      ) : null}
      {message.content ? (
        <Text
          selectable
          style={[styles.messageText, { color: palette.textSecondary }]}
          maxFontSizeMultiplier={2}
        >
          {message.content}
        </Text>
      ) : message.role === 'assistant' && statusLabel === copy.models.generating ? (
        <Text style={[styles.messageText, { color: palette.muted }]}>{copy.models.generating}…</Text>
      ) : null}
      {usageLabel ? (
        <Text style={[styles.usage, { color: palette.faint }]} maxFontSizeMultiplier={1.7}>
          {usageLabel}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingBottom: spacing.xxl },
  selectorBlock: { marginTop: spacing.sm },
  choiceRow: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs,
    gap: spacing.sm,
  },
  choice: {
    minHeight: touchTarget,
    maxWidth: 220,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceLabel: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  capabilityRow: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  privacy: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    fontSize: 11,
    lineHeight: 16,
  },
  notice: { marginHorizontal: spacing.lg, marginTop: spacing.sm },
  recovery: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    paddingBottom: spacing.sm,
    borderBottomWidth: layout.hairline,
    gap: spacing.sm,
  },
  transcript: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.md,
  },
  message: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  messageHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  messageIdentity: {
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  author: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '700',
  },
  reasoning: {
    paddingLeft: spacing.sm,
    borderLeftWidth: 2,
    gap: 2,
  },
  reasoningLabel: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  reasoningText: {
    fontSize: typeScale.caption,
    lineHeight: 19,
  },
  messageText: {
    fontSize: typeScale.body,
    lineHeight: 24,
  },
  usage: {
    fontSize: 11,
    lineHeight: 16,
  },
  composerSafe: {
    paddingTop: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderTopWidth: layout.hairline,
    borderTopColor: 'transparent',
  },
  composer: {
    minHeight: 58,
    maxHeight: 168,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    paddingVertical: spacing.xs,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: touchTarget,
    maxHeight: 136,
    paddingVertical: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 22,
  },
});
