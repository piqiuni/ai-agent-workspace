import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Bot, Save, Send, TerminalSquare } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StatusPill,
} from '../src/components/common';
import { scenarioById } from '../src/domain/scenarios';
import { useOfflineData } from '../src/features/drafts/OfflineDataProvider';
import { useAppShell } from '../src/state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../src/theme/tokens';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import {
  ComposeView,
  useGatewayCompose,
  type ComposeResultRef,
} from '../src/features/compose';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

type ExecutionMode = 'cli' | 'assistant';

export default function ComposeScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId, demoPreviewAvailable } = useAppShell();
  const source = useGatewaySource();
  const condition = classifyProductionEntryCondition(source, demoPreviewAvailable);
  const demoEnabled = condition === 'demo';
  const catalog = demoEnabled ? demoRuntime.createComposeCatalog() : null;
  const workspaces = catalog?.workspaces ?? [];
  const assistants = catalog?.assistants ?? [];
  const { busy: offlineBusy, getDraft, saveDraft } = useOfflineData();
  const scenario = scenarioById(scenarioId);
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [mode, setMode] = useState<ExecutionMode>('cli');
  const [assistantId, setAssistantId] = useState(assistants[0]?.id ?? '');
  const [prompt, setPrompt] = useState('');
  const [draftSaved, setDraftSaved] = useState(false);

  const openCreatedResult = useCallback(
    (ref: ComposeResultRef) => {
      if (ref.kind === 'conversation') {
        router.replace(`/session/${encodeURIComponent(ref.id)}`);
        return;
      }
      router.replace({ pathname: '/assistant', params: { chatId: ref.id } });
    },
    [router],
  );

  const real = useGatewayCompose(source, !demoEnabled, {
    onDraftClear: () => {
      setPrompt('');
      setDraftSaved(false);
    },
  });

  const assistant = assistants.find((entry) => entry.id === assistantId);
  const canAct = demoEnabled && prompt.trim().length > 0 && !offlineBusy;
  const draftTargetId = mode === 'assistant' ? assistantId || undefined : 'cli-session';
  const draftId = `compose:${mode}:${workspaceId || 'default'}:${draftTargetId ?? 'assistant'}`;

  useEffect(() => {
    if (!demoEnabled) return undefined;
    let active = true;
    void getDraft({ draftId })
      .then((draft) => {
        if (!active || !draft) return;
        setPrompt((current) => (current.length === 0 ? draft.body : current));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [demoEnabled, draftId, getDraft]);

  const submitDemo = async () => {
    if (!canAct || !demoEnabled) return;
    if (scenario.writable) {
      Alert.alert(copy.compose.previewTitle, copy.compose.previewBody);
      return;
    }
    try {
      await saveDraft({
        draftId,
        target: workspaceId
          ? { kind: 'workspace', id: workspaceId }
          : { kind: 'new-conversation' },
        body: prompt,
      });
      setDraftSaved(true);
    } catch {
      Alert.alert(copy.compose.draftSaveFailedTitle, copy.compose.draftSaveFailedBody);
    }
  };

  if (!demoEnabled) {
    if (real.kind === 'unavailable') {
      return (
        <ProductionEntryState
          condition={real.condition}
          title={copy.compose.title}
          onReconnect={() => router.push('/connect')}
          onBack={() => router.back()}
        />
      );
    }
    return (
      <ComposeView
        state={real.state}
        onBack={() => router.back()}
        onReconnect={() => router.push('/connect')}
        onRefresh={() => void real.refresh()}
        onSelectMode={real.selectMode}
        onSelectHost={real.selectHost}
        onSelectWorkspace={real.selectWorkspace}
        onSelectProvider={real.selectProvider}
        onSelectAssistant={real.selectAssistant}
        onChangeModelId={real.setModelId}
        onChangePrompt={real.setPrompt}
        onSubmit={() => {
          void real.submit().then((outcome) => {
            if (outcome.kind === 'completed') {
              openCreatedResult(outcome.resultRef);
            }
          });
        }}
        onCheckStatus={() => void real.checkOperationStatus()}
        onOpenResult={openCreatedResult}
        onDismissPending={() => void real.dismissPending()}
      />
    );
  }

  return (
    <ScreenContainer edges={['top', 'bottom']}>
      <ScreenHeader
        title={copy.compose.title}
        subtitle={scenario.writable ? copy.connect.sourceDemo : copy.common.readOnly}
        backAction={{ label: copy.common.close, onPress: () => router.back() }}
      />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {!scenario.writable ? (
            <InlineNotice text={copy.compose.offlineNotice} tone="warning" />
          ) : null}
          {draftSaved ? (
            <InlineNotice text={copy.compose.draftSavedBody} tone="success" />
          ) : null}

          <SectionHeader title={copy.compose.target} />
          <View style={styles.optionList}>
            {workspaces.map((workspace) => {
              const selected = workspace.id === workspaceId;
              return (
                <Pressable
                  key={workspace.id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={workspace.label}
                  onPress={() => setWorkspaceId(workspace.id)}
                  style={[
                    styles.option,
                    {
                      backgroundColor: selected ? palette.accentSoft : palette.surface,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[styles.optionLabel, { color: selected ? palette.accentText : palette.textSecondary }]}
                    maxFontSizeMultiplier={1.8}
                  >
                    {workspace.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <SectionHeader title={copy.compose.mode} />
          <View style={styles.modeRow}>
            <ModeCard
              selected={mode === 'cli'}
              icon={TerminalSquare}
              title={copy.compose.cli}
              body={copy.compose.cliBody}
              onPress={() => setMode('cli')}
            />
            <ModeCard
              selected={mode === 'assistant'}
              icon={Bot}
              title={copy.compose.assistant}
              body={copy.compose.assistantBody}
              onPress={() => setMode('assistant')}
            />
          </View>

          {mode === 'assistant' ? (
            <>
              <SectionHeader title={copy.compose.assistantLabel} />
              <View style={styles.optionList}>
                {assistants.map((entry) => {
                  const selected = entry.id === assistantId;
                  return (
                    <Pressable
                      key={entry.id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={`${entry.name}, ${entry.capability}`}
                      onPress={() => setAssistantId(entry.id)}
                      style={[
                        styles.assistantOption,
                        {
                          backgroundColor: selected ? palette.accentSoft : palette.surface,
                          borderColor: selected ? palette.accent : palette.border,
                        },
                      ]}
                    >
                      <View style={styles.assistantTop}>
                        <Text
                          style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
                          maxFontSizeMultiplier={1.7}
                        >
                          {entry.name}
                        </Text>
                        <StatusPill
                          label={entry.capability === 'chat-only' ? 'Chat only' : 'Tool capable'}
                          tone={entry.capability === 'chat-only' ? 'neutral' : 'warning'}
                        />
                      </View>
                      <Text style={[styles.optionDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                        {entry.modelLabel} · {entry.description}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          ) : null}

          <SectionHeader title={copy.compose.prompt} />
          <TextInput
            accessibilityLabel={copy.compose.prompt}
            value={prompt}
            onChangeText={(value) => {
              setPrompt(value);
              setDraftSaved(false);
            }}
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
          <Text style={[styles.selectionSummary, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {mode === 'assistant' && assistant
              ? `${assistant.name} · ${assistant.capability}`
              : `${copy.compose.cli} · Windows Provider`}
          </Text>

          <View style={styles.submitRow}>
            <ActionButton
              label={
                scenario.writable
                  ? copy.compose.submitPreview
                  : offlineBusy
                    ? copy.compose.savingDraft
                    : copy.compose.saveDraft
              }
              icon={scenario.writable ? Send : Save}
              disabled={!canAct}
              onPress={() => {
                void submitDemo();
              }}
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
  icon: Icon,
  title,
  body,
  onPress,
}: {
  selected: boolean;
  icon: typeof Bot;
  title: string;
  body: string;
  onPress: () => void;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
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

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxxl },
  optionList: { gap: spacing.sm },
  option: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    justifyContent: 'center',
  },
  optionLabel: { fontSize: typeScale.bodySmall, lineHeight: 20, fontWeight: '600' },
  optionDetail: { marginTop: spacing.xs, fontSize: typeScale.caption, lineHeight: 18 },
  modeRow: { flexDirection: 'row', gap: spacing.sm },
  modeCard: {
    flex: 1,
    minWidth: 0,
    minHeight: 132,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  modeTitle: { fontSize: typeScale.bodySmall, lineHeight: 20, fontWeight: '700' },
  modeBody: { fontSize: typeScale.caption, lineHeight: 18 },
  assistantOption: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
  assistantTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  prompt: {
    minHeight: 150,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    fontSize: typeScale.body,
    lineHeight: 24,
  },
  selectionSummary: { marginTop: spacing.sm, fontSize: typeScale.caption, lineHeight: 18 },
  submitRow: { marginTop: spacing.xl, alignItems: 'flex-start' },
});
