import { useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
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
import {
  ArrowLeft,
  FileCode2,
  PanelRight,
  Paperclip,
  Play,
  Send,
  Square,
  SquareTerminal,
  Workflow,
  X,
} from 'lucide-react-native';
import {
  ActionButton,
  IconButton,
  InlineNotice,
  ProviderBadge,
  ScreenContainer,
  ScreenHeader,
  StateView,
  StatusPill,
} from '../../src/components/common';
import { demoData, demoTranscripts } from '../../src/fixtures/demoData';
import {
  fixtureChanges,
  fixtureOrchestration,
  fixtureTerminalLines,
} from '../../src/fixtures/inspectors';
import { decodeSessionId } from '../../src/domain/navigation';
import { contentStateFor, scenarioById, sessionStatusLabels } from '../../src/domain/scenarios';
import { findSession } from '../../src/domain/viewModels';
import type { TranscriptItem } from '../../src/domain/types';
import { useAppShell } from '../../src/state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../../src/theme/tokens';

type InspectorTab = 'changes' | 'terminal' | 'preview' | 'orchestration';

export default function SessionScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ sessionId?: string | string[] }>();
  const { palette, copy, scenarioId } = useAppShell();
  const sessionId = decodeSessionId(params.sessionId);
  const session = useMemo(
    () => (sessionId ? findSession(demoData.hosts, sessionId) : null),
    [sessionId],
  );
  const [draft, setDraft] = useState('');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const scenario = scenarioById(scenarioId);
  const contentState = contentStateFor(scenarioId);
  const transcript = (sessionId && demoTranscripts[sessionId]) || demoTranscripts['session-mobile'] || [];
  const writable = scenario.writable && contentState === 'ready';

  if (!session || contentState === 'empty') {
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        <ScreenHeader
          title="Session unavailable"
          backAction={{ label: copy.common.back, onPress: () => router.back() }}
        />
        <StateView
          kind="empty"
          title="Session not found"
          body="The target does not exist in the current fixture Gateway."
        />
      </ScreenContainer>
    );
  }

  if (contentState === 'loading') {
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        <ScreenHeader
          title={session.title}
          backAction={{ label: copy.common.back, onPress: () => router.back() }}
        />
        <StateView kind="loading" title={copy.work.loadingTitle} body={copy.work.loadingBody} />
      </ScreenContainer>
    );
  }

  if (contentState === 'error') {
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        <ScreenHeader
          title={session.title}
          backAction={{ label: copy.common.back, onPress: () => router.back() }}
        />
        <StateView kind="error" title={copy.work.errorTitle} body={copy.work.errorBody} />
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={session.title}
        subtitle={`${session.hostName} · ${session.workspaceName}`}
        backAction={{ label: copy.common.back, onPress: () => router.back() }}
        right={
          <IconButton
            icon={PanelRight}
            label={copy.session.inspector}
            onPress={() => setInspectorOpen(true)}
          />
        }
      />
      <View style={styles.contextStrip}>
        <ProviderBadge provider={session.provider} label={session.providerLabel} />
        <StatusPill label={sessionStatusLabels[session.status]} tone={session.status === 'waiting' ? 'warning' : 'accent'} />
        <Text style={[styles.route, { color: palette.muted }]} maxFontSizeMultiplier={1.6}>
          Relay · {session.modelLabel}
        </Text>
      </View>

      {scenario.id === 'offline' ? (
        <InlineNotice text={copy.work.cachedLabel} tone="warning" style={styles.banner} />
      ) : null}
      {session.status === 'waiting' ? (
        <InlineNotice text={copy.session.approvalHint} tone="warning" style={styles.banner} />
      ) : null}
      {notice ? <InlineNotice text={notice} tone="info" style={styles.banner} /> : null}

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={12}
      >
        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.transcript}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {transcript.map((item) => (
            <TranscriptRow key={item.id} item={item} />
          ))}
        </ScrollView>

        <SafeAreaView edges={['bottom']} style={[styles.composerSafe, { backgroundColor: palette.canvas }]}>
          {!writable ? (
            <Text style={[styles.disabledHint, { color: palette.warning }]} maxFontSizeMultiplier={1.8}>
              {copy.session.writableDisabled}
            </Text>
          ) : null}
          <View
            style={[
              styles.composer,
              { backgroundColor: palette.surface, borderColor: palette.borderStrong },
            ]}
          >
            <IconButton
              icon={Paperclip}
              label={copy.session.attach}
              variant="plain"
              disabled={!writable}
              onPress={() => setNotice(copy.compose.previewBody)}
            />
            <TextInput
              accessibilityLabel={copy.session.composerPlaceholder}
              value={draft}
              onChangeText={setDraft}
              editable={writable}
              multiline
              placeholder={copy.session.composerPlaceholder}
              placeholderTextColor={palette.faint}
              selectionColor={palette.accent}
              style={[styles.input, { color: palette.text }]}
            />
            <ActionButton
              label={copy.session.send}
              icon={Send}
              compact
              disabled={!writable || draft.trim().length === 0}
              onPress={() => setNotice(copy.session.previewNotice)}
              testID="send-message"
            />
          </View>
        </SafeAreaView>
      </KeyboardAvoidingView>

      <InspectorSheet
        visible={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
      />
    </ScreenContainer>
  );
}

function TranscriptRow({ item }: { item: TranscriptItem }) {
  const { palette, copy } = useAppShell();
  const [expanded, setExpanded] = useState(false);
  if (item.kind === 'notice') {
    return <InlineNotice text={item.text} tone="info" />;
  }
  if (item.kind === 'tool') {
    return (
      <View style={[styles.toolCard, { backgroundColor: palette.codeSurface, borderColor: palette.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`${item.toolName}. ${item.summary}`}
          onPress={() => setExpanded((value) => !value)}
          style={styles.toolHeader}
        >
          <SquareTerminal color={palette.cyan} size={17} strokeWidth={2} />
          <View style={styles.toolCopy}>
            <Text style={[styles.toolName, { color: palette.codeText }]} maxFontSizeMultiplier={1.8}>
              {item.toolName}
            </Text>
            <Text style={[styles.toolSummary, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
              {item.summary}
            </Text>
          </View>
          <Text style={[styles.expandText, { color: palette.accentText }]}>{expanded ? 'Hide' : 'Show'}</Text>
        </Pressable>
        {expanded ? (
          <Text
            selectable
            style={[styles.toolOutput, { color: palette.codeText }]}
            maxFontSizeMultiplier={1.8}
          >
            {item.outputPreview}
          </Text>
        ) : null}
      </View>
    );
  }
  const isUser = item.kind === 'user';
  return (
    <View
      style={[
        styles.message,
        isUser
          ? { backgroundColor: palette.userBubble, borderColor: palette.borderStrong }
          : { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.messageMeta}>
        <Text style={[styles.author, { color: isUser ? palette.accentText : palette.text }]} maxFontSizeMultiplier={1.7}>
          {item.authorLabel}
        </Text>
        <Text style={[styles.time, { color: palette.faint }]}>{item.timeLabel}</Text>
      </View>
      <Text
        selectable
        style={[styles.messageText, { color: palette.textSecondary }]}
        maxFontSizeMultiplier={2}
      >
        {item.text}
      </Text>
    </View>
  );
}

function InspectorSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { palette, copy } = useAppShell();
  const [tab, setTab] = useState<InspectorTab>('changes');
  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof FileCode2 }> = [
    { id: 'changes', label: copy.session.changes, icon: FileCode2 },
    { id: 'terminal', label: copy.session.terminal, icon: SquareTerminal },
    { id: 'preview', label: copy.session.preview, icon: PanelRight },
    { id: 'orchestration', label: copy.session.orchestration, icon: Workflow },
  ];
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={[styles.modalRoot, { backgroundColor: palette.scrim }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={copy.common.close} />
        <SafeAreaView
          edges={['bottom']}
          style={[styles.sheet, { backgroundColor: palette.surfaceRaised, borderColor: palette.borderStrong }]}
        >
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: palette.text }]}>{copy.session.inspector}</Text>
            <IconButton icon={X} label={copy.common.close} variant="plain" onPress={onClose} />
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sheetTabs}>
            {tabs.map((entry) => {
              const selected = entry.id === tab;
              const Icon = entry.icon;
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  accessibilityLabel={entry.label}
                  onPress={() => setTab(entry.id)}
                  style={[
                    styles.sheetTab,
                    {
                      backgroundColor: selected ? palette.accentSoft : palette.surface,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Icon color={selected ? palette.accentText : palette.muted} size={17} strokeWidth={2} />
                  <Text
                    style={[styles.sheetTabLabel, { color: selected ? palette.accentText : palette.textSecondary }]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <View style={styles.sheetBody}>
            {tab === 'changes'
              ? fixtureChanges.map((file) => (
                  <View key={file.path} style={[styles.changeRow, { borderColor: palette.border }]}>
                    <Text style={[styles.filePath, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
                      {file.path}
                    </Text>
                    <Text style={[styles.changeStat, { color: palette.success }]}>
                      +{file.additions} / -{file.deletions}
                    </Text>
                  </View>
                ))
              : null}
            {tab === 'terminal' ? (
              <View style={[styles.terminal, { backgroundColor: palette.codeSurface }]}>
                <Text style={[styles.terminalLabel, { color: palette.cyan }]}>{copy.session.readOnlyTerminal}</Text>
                <Text selectable style={[styles.terminalText, { color: palette.codeText }]}>
                  {fixtureTerminalLines.join('\n')}
                </Text>
              </View>
            ) : null}
            {tab === 'preview' ? (
              <StateView kind="empty" title={copy.session.preview} body={copy.session.noPreview} />
            ) : null}
            {tab === 'orchestration' ? (
              <View style={[styles.noteBox, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <Play color={palette.accentText} size={18} strokeWidth={2} />
                <View style={styles.noteCopy}>
                  <Text style={[styles.noteTitle, { color: palette.text }]}>{fixtureOrchestration.label}</Text>
                  <Text style={[styles.noteBody, { color: palette.muted }]}>{fixtureOrchestration.summary}</Text>
                </View>
              </View>
            ) : null}
          </View>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  contextStrip: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  route: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    flexShrink: 1,
  },
  banner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  transcript: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
    gap: spacing.md,
  },
  message: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
  messageMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  author: {
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '700',
  },
  time: {
    fontSize: 11,
    lineHeight: 15,
  },
  messageText: {
    marginTop: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 24,
  },
  toolCard: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  toolHeader: {
    minHeight: 56,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  toolCopy: {
    flex: 1,
    minWidth: 0,
  },
  toolName: {
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '700',
  },
  toolSummary: {
    marginTop: 2,
    fontSize: 11,
    lineHeight: 16,
  },
  expandText: {
    fontSize: typeScale.caption,
    fontWeight: '600',
  },
  toolOutput: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderTopWidth: layout.hairline,
    borderTopColor: 'rgba(128,128,128,0.25)',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typeScale.mono,
    lineHeight: 20,
  },
  composerSafe: {
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.sm,
  },
  disabledHint: {
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.sm,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  composer: {
    minHeight: 62,
    padding: 6,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: touchTarget,
    maxHeight: 120,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 22,
  },
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '76%',
    paddingTop: spacing.sm,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderWidth: layout.hairline,
  },
  sheetHeader: {
    minHeight: 52,
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    fontSize: typeScale.title,
    lineHeight: 25,
    fontWeight: '700',
  },
  sheetTabs: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  sheetTab: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  sheetTabLabel: {
    fontSize: typeScale.label,
    fontWeight: '600',
  },
  sheetBody: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.sm,
  },
  changeRow: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.xs,
  },
  filePath: {
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '600',
  },
  changeStat: {
    fontSize: 11,
    lineHeight: 16,
  },
  terminal: {
    padding: spacing.md,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  terminalLabel: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
  terminalText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typeScale.mono,
    lineHeight: 20,
  },
  noteBox: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  noteCopy: {
    flex: 1,
    minWidth: 0,
  },
  noteTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  noteBody: {
    marginTop: 3,
    fontSize: typeScale.label,
    lineHeight: 19,
  },
});
