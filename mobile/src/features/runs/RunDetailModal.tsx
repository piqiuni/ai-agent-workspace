import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowRight, Inbox, X } from 'lucide-react-native';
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
import type { RunsTaskItem } from './types';

export function RunDetailModal({
  task,
  now,
  onClose,
  onOpenSession,
  onOpenApprovalInbox,
}: {
  readonly task: RunsTaskItem | null;
  readonly now: number;
  onClose: () => void;
  onOpenSession?: (task: RunsTaskItem) => void;
  onOpenApprovalInbox?: (task: RunsTaskItem) => void;
}) {
  const { palette, copy } = useAppShell();
  if (!task) return null;
  const title = task.title ?? copy.runs.untitledTask;
  const stateLabel = copy.runs.states[task.state];
  const provider = providerDisplayLabel(task.provider) ?? copy.runs.providerNone;
  const updated = formatRelativeTimestamp(task.updatedAt, now, copy.runs.time);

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
            contentContainerStyle={styles.body}
            showsVerticalScrollIndicator={false}
          >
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
