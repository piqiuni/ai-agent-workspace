import { useEffect, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  ArrowRight,
  FileCode2,
  Inbox,
  Info,
  PanelRight,
  X,
} from 'lucide-react-native';
import {
  ActionButton,
  IconButton,
  InlineNotice,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import {
  formatRelativeTimestamp,
  providerDisplayLabel,
} from './presentation';
import { taskStateTone } from './projection';
import { useRunArtifacts } from './useRunArtifacts';
import type { RunsTaskItem } from './types';
import { ArtifactChangesPanel } from '../artifacts/ArtifactChangesPanel';
import { ArtifactPreviewPanel } from '../artifacts/ArtifactPreviewPanel';
import type { ArtifactGatewayClient } from '../artifacts/types';

export function RunDetailModal({
  task,
  now,
  onClose,
  onOpenSession,
  onOpenApprovalInbox,
  artifactClientForTask,
}: {
  readonly task: RunsTaskItem | null;
  readonly now: number;
  onClose: () => void;
  onOpenSession?: (task: RunsTaskItem) => void;
  onOpenApprovalInbox?: (task: RunsTaskItem) => void;
  readonly artifactClientForTask?:
    | ((task: RunsTaskItem) => ArtifactGatewayClient)
    | null;
}) {
  const { palette, copy } = useAppShell();
  const [tab, setTab] = useState<'details' | 'changes' | 'preview'>('details');
  const [notice, setNotice] = useState<string | null>(null);
  const {
    state: artifactState,
    controller: artifactController,
  } = useRunArtifacts(task, artifactClientForTask ?? null);
  useEffect(() => {
    setTab('details');
    setNotice(null);
  }, [task?.id]);
  if (!task) return null;
  const title = task.title ?? copy.runs.untitledTask;
  const stateLabel = copy.runs.states[task.state];
  const provider = providerDisplayLabel(task.provider) ?? copy.runs.providerNone;
  const updated = formatRelativeTimestamp(task.updatedAt, now, copy.runs.time);
  const tabs = [
    { id: 'details' as const, label: copy.runs.task, icon: Info },
    { id: 'changes' as const, label: copy.artifacts.changes, icon: FileCode2 },
    { id: 'preview' as const, label: copy.artifacts.previewTitle, icon: PanelRight },
  ];

  return (
    <Modal
      transparent
      visible
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <View style={styles.overlay}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: palette.scrim }]}
          onPress={onClose}
          accessible={false}
        />
        <SafeAreaView
          edges={['bottom']}
          style={[
            styles.sheet,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <View style={[styles.sheetHeader, { borderBottomColor: palette.border }]}>
            <View style={styles.sheetHeaderCopy}>
              <Text
                accessibilityRole="header"
                style={[styles.sheetTitle, { color: palette.text }]}
                maxFontSizeMultiplier={1.8}
              >
                {copy.runs.detailsTitle}
              </Text>
              <StatusPill label={stateLabel} tone={taskStateTone(task.state)} />
            </View>
            <IconButton
              icon={X}
              label={copy.runs.detailsClose}
              onPress={onClose}
              variant="plain"
            />
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.tabs}
            style={styles.tabScroll}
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
                    styles.tab,
                    {
                      backgroundColor: selected
                        ? palette.surfaceSelected
                        : palette.surface,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                  testID={`run-detail-tab-${entry.id}`}
                >
                  <Icon
                    color={selected ? palette.accentText : palette.muted}
                    size={17}
                    strokeWidth={2}
                  />
                  <Text
                    style={[
                      styles.tabLabel,
                      { color: selected ? palette.accentText : palette.text },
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
            contentContainerStyle={styles.body}
            showsVerticalScrollIndicator={false}
          >
            {tab === 'details' ? (
              <>
                <Text
                  style={[styles.taskTitle, { color: palette.text }]}
                  maxFontSizeMultiplier={1.8}
                >
                  {title}
                </Text>
                <InlineNotice text={copy.runs.detailsReadOnly} tone="info" />

                <View style={[styles.details, { borderColor: palette.border }]}>
                  <DetailRow label={copy.runs.detailKind} value={copy.runs.kinds[task.kind]} />
                  <DetailRow label={copy.runs.detailProvider} value={provider} />
                  <DetailRow label={copy.runs.detailHost} value={task.hostName} />
                  <DetailRow
                    label={copy.runs.detailAvailability}
                    value={copy.runs.availability[task.availability]}
                  />
                  <DetailRow
                    label={copy.runs.detailFreshness}
                    value={copy.runs.freshness[task.sourceFreshness]}
                  />
                  <DetailRow
                    label={copy.runs.detailSource}
                    value={copy.runs.sources[task.source]}
                  />
                  <DetailRow label={copy.runs.detailUpdated} value={updated} />
                  {task.errorCode ? (
                    <DetailRow label={copy.runs.detailError} value={task.errorCode} />
                  ) : null}
                </View>

                <View style={styles.actions}>
                  {task.conversationId && onOpenSession ? (
                    <ActionButton
                      label={copy.runs.openSession}
                      icon={ArrowRight}
                      onPress={() => onOpenSession(task)}
                      testID="run-detail-open-session"
                    />
                  ) : null}
                  {task.state === 'waiting_approval' && onOpenApprovalInbox ? (
                    <ActionButton
                      label={copy.runs.openApprovalInbox}
                      icon={Inbox}
                      variant={task.conversationId ? 'secondary' : 'primary'}
                      onPress={() => onOpenApprovalInbox(task)}
                      testID="run-detail-open-inbox"
                    />
                  ) : null}
                </View>
                {!task.conversationId ? (
                  <Text
                    style={[styles.noSession, { color: palette.muted }]}
                    maxFontSizeMultiplier={1.8}
                  >
                    {copy.runs.noSession}
                  </Text>
                ) : null}
              </>
            ) : null}

            {tab === 'changes' ? (
              <ArtifactChangesPanel
                state={artifactState}
                controller={artifactController}
              />
            ) : null}

            {tab === 'preview' ? (
              <>
                {notice ? <InlineNotice text={notice} tone="info" /> : null}
                <ArtifactPreviewPanel
                  state={artifactState}
                  controller={artifactController}
                  onNotice={setNotice}
                />
              </>
            ) : null}
          </ScrollView>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

function DetailRow({ label, value }: { readonly label: string; readonly value: string }) {
  const { palette } = useAppShell();
  return (
    <View style={[styles.detailRow, { borderBottomColor: palette.border }]}>
      <Text
        style={[styles.detailLabel, { color: palette.muted }]}
        maxFontSizeMultiplier={1.7}
      >
        {label}
      </Text>
      <Text
        style={[styles.detailValue, { color: palette.text }]}
        maxFontSizeMultiplier={1.8}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '86%',
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderWidth: layout.hairline,
    overflow: 'hidden',
  },
  sheetHeader: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderBottomWidth: layout.hairline,
  },
  sheetHeaderCopy: {
    flex: 1,
    minWidth: 0,
    gap: spacing.xs,
  },
  sheetTitle: {
    fontSize: typeScale.title,
    lineHeight: 26,
    fontWeight: '700',
  },
  tabs: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  tabScroll: {
    flexGrow: 0,
  },
  tab: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  tabLabel: {
    fontSize: typeScale.label,
    fontWeight: '600',
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xxl,
    gap: spacing.md,
  },
  taskTitle: {
    fontSize: typeScale.title,
    lineHeight: 27,
    fontWeight: '700',
  },
  details: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    paddingHorizontal: spacing.md,
  },
  detailRow: {
    minHeight: 44,
    paddingVertical: spacing.sm,
    borderBottomWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  detailLabel: {
    fontSize: typeScale.caption,
    lineHeight: 19,
    flexShrink: 1,
  },
  detailValue: {
    flex: 1,
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
    textAlign: 'right',
  },
  actions: {
    gap: spacing.sm,
  },
  noSession: {
    fontSize: typeScale.caption,
    lineHeight: 19,
    textAlign: 'center',
  },
});
