import { StyleSheet, Text, View } from 'react-native';
import { PressableRow, StatusPill } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, spacing, typeScale } from '../../theme/tokens';
import {
  formatRelativeTimestamp,
  providerDisplayLabel,
} from './presentation';
import { taskStateTone } from './projection';
import type { RunsTaskItem } from './types';

export function TaskCard({
  task,
  now,
  onPress,
}: {
  readonly task: RunsTaskItem;
  readonly now: number;
  onPress: () => void;
}) {
  const { palette, copy } = useAppShell();
  const title = task.title ?? copy.runs.untitledTask;
  const stateLabel = copy.runs.states[task.state];
  const availabilityLabel = copy.runs.availability[task.availability];
  const provider = providerDisplayLabel(task.provider) ?? copy.runs.providerNone;
  const updated = formatRelativeTimestamp(task.updatedAt, now, copy.runs.time);
  const availabilityColor =
    task.availability === 'reachable' ? palette.success : palette.warning;

  return (
    <PressableRow
      onPress={onPress}
      accessibilityLabel={`${title}, ${stateLabel}, ${copy.runs.detailHost} ${task.hostName}, ${availabilityLabel}`}
      testID={`run-task-${task.id}`}
    >
      <View style={styles.topRow}>
        <StatusPill label={stateLabel} tone={taskStateTone(task.state)} />
        <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
          {updated}
        </Text>
      </View>
      <Text
        style={[styles.title, { color: palette.text }]}
        maxFontSizeMultiplier={1.8}
      >
        {title}
      </Text>
      <Text style={[styles.meta, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {copy.runs.kinds[task.kind]} · {provider}
      </Text>
      <View style={[styles.separateMeta, { borderTopColor: palette.border }]}>
        <Text style={[styles.metaLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
          {copy.runs.detailHost}: {task.hostName}
        </Text>
        <Text
          style={[styles.reachability, { color: availabilityColor }]}
          maxFontSizeMultiplier={1.7}
        >
          {availabilityLabel}
        </Text>
      </View>
      <Text style={[styles.secondaryMeta, { color: palette.faint }]} maxFontSizeMultiplier={1.7}>
        {copy.runs.detailFreshness}: {copy.runs.freshness[task.sourceFreshness]} ·{' '}
        {copy.runs.detailSource}: {copy.runs.sources[task.source]}
      </Text>
    </PressableRow>
  );
}

const styles = StyleSheet.create({
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  time: {
    fontSize: 11,
    lineHeight: 16,
    flexShrink: 1,
    textAlign: 'right',
  },
  title: {
    marginTop: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  meta: {
    marginTop: 4,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  separateMeta: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  metaLabel: {
    fontSize: 11,
    lineHeight: 16,
    flexShrink: 1,
  },
  reachability: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
  secondaryMeta: {
    marginTop: spacing.xs,
    fontSize: 11,
    lineHeight: 16,
  },
});
