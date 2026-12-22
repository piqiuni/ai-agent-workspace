import { useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  FileCode2,
  PanelRight,
  Play,
  SquareTerminal,
  Workflow,
  X,
} from 'lucide-react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { IconButton } from '../../components/common';
import { ArtifactChangesPanel } from '../artifacts/ArtifactChangesPanel';
import { ArtifactPreviewPanel } from '../artifacts/ArtifactPreviewPanel';
import { fixtureDownloadReceipts } from '../artifacts/fixtureGateway';
import { useFixtureArtifacts } from '../artifacts/useFixtureArtifacts';
import type { ScenarioId } from '../../domain/types';
import {
  fixtureOrchestration,
  fixtureTerminalLines,
} from '../../fixtures/inspectors';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';

type InspectorTab = 'changes' | 'terminal' | 'preview' | 'orchestration';

export function SessionInspectorSheet({
  visible,
  sessionId,
  scenarioId,
  onNotice,
  onClose,
}: {
  readonly visible: boolean;
  readonly sessionId: string;
  readonly scenarioId: ScenarioId;
  readonly onNotice: (message: string | null) => void;
  readonly onClose: () => void;
}) {
  const { palette, copy } = useAppShell();
  const [tab, setTab] = useState<InspectorTab>('changes');
  const { state: artifactState, controller: artifactController } = useFixtureArtifacts(
    scenarioId,
    sessionId,
  );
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
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel={copy.common.close}
        />
        <SafeAreaView
          edges={['bottom']}
          style={[
            styles.sheet,
            {
              backgroundColor: palette.surfaceRaised,
              borderColor: palette.borderStrong,
            },
          ]}
        >
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: palette.text }]}>
              {copy.session.inspector}
            </Text>
            <IconButton
              icon={X}
              label={copy.common.close}
              variant="plain"
              onPress={onClose}
            />
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.sheetTabs}
          >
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
                      backgroundColor: selected
                        ? palette.accentSoft
                        : palette.surface,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Icon
                    color={selected ? palette.accentText : palette.muted}
                    size={17}
                    strokeWidth={2}
                  />
                  <Text
                    style={[
                      styles.sheetTabLabel,
                      { color: selected ? palette.accentText : palette.textSecondary },
                    ]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <ScrollView
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            style={styles.sheetScroll}
            contentContainerStyle={styles.sheetBody}
          >
            {tab === 'changes' ? (
              <ArtifactChangesPanel
                state={artifactState}
                controller={artifactController}
              />
            ) : null}
            {tab === 'terminal' ? (
              <View
                style={[styles.terminal, { backgroundColor: palette.codeSurface }]}
              >
                <Text style={[styles.terminalLabel, { color: palette.cyan }]}>
                  {copy.session.readOnlyTerminal}
                </Text>
                <Text selectable style={[styles.terminalText, { color: palette.codeText }]}>
                  {fixtureTerminalLines.join('\n')}
                </Text>
              </View>
            ) : null}
            {tab === 'preview' ? (
              <ArtifactPreviewPanel
                state={artifactState}
                controller={artifactController}
                receipts={fixtureDownloadReceipts}
                onNotice={onNotice}
              />
            ) : null}
            {tab === 'orchestration' ? (
              <View
                style={[
                  styles.noteBox,
                  { borderColor: palette.border, backgroundColor: palette.surface },
                ]}
              >
                <Play color={palette.accentText} size={18} strokeWidth={2} />
                <View style={styles.noteCopy}>
                  <Text style={[styles.noteTitle, { color: palette.text }]}>
                    {fixtureOrchestration.label}
                  </Text>
                  <Text style={[styles.noteBody, { color: palette.muted }]}>
                    {fixtureOrchestration.summary}
                  </Text>
                </View>
              </View>
            ) : null}
          </ScrollView>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
  sheetScroll: {
    flexShrink: 1,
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
