import { StyleSheet, Text, View } from 'react-native';
import {
  CircleAlert,
  CircleCheck,
  CircleHelp,
  FileWarning,
  MessageSquareText,
  ShieldAlert,
} from 'lucide-react-native';
import { useAppShell } from '../state/AppShellContext';
import { attentionKindLabels } from '../domain/scenarios';
import type { AttentionItem, AttentionKind } from '../domain/types';
import { layout, radius, spacing, typeScale } from '../theme/tokens';
import { PressableRow, StatusPill } from './common';

const kindIcon = {
  approval: ShieldAlert,
  'user-input': MessageSquareText,
  failure: CircleAlert,
  completion: CircleCheck,
  unknown: CircleHelp,
} as const;

function toneOf(item: AttentionItem): 'neutral' | 'warning' | 'danger' | 'success' {
  if (item.severity === 'danger') return 'danger';
  if (item.severity === 'warning') return 'warning';
  return item.kind === 'completion' ? 'success' : 'neutral';
}

export function AttentionCard({
  item,
  onPress,
}: {
  item: AttentionItem;
  onPress?: () => void;
}) {
  const { palette, copy } = useAppShell();
  const Icon = kindIcon[item.kind as AttentionKind];
  return (
    <PressableRow
      onPress={onPress}
      accessibilityLabel={`${attentionKindLabels[item.kind]}: ${item.title}. ${item.workspaceLabel}, ${item.hostLabel}`}
      testID={`attention-${item.id}`}
    >
      <View style={styles.topRow}>
        <View style={styles.kindRow}>
          <Icon
            color={
              item.severity === 'danger'
                ? palette.danger
                : item.severity === 'warning'
                  ? palette.warning
                  : palette.accentText
            }
            size={18}
            strokeWidth={2}
          />
          <StatusPill label={attentionKindLabels[item.kind]} tone={toneOf(item)} />
        </View>
        <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.6}>
          {item.createdLabel}
        </Text>
      </View>
      <Text style={[styles.title, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {item.title}
      </Text>
      <Text style={[styles.summary, { color: palette.textSecondary }]} maxFontSizeMultiplier={1.9}>
        {item.summary}
      </Text>
      <View style={[styles.footer, { borderTopColor: palette.border }]}>
        <Text style={[styles.context, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
          {item.workspaceLabel} · {item.hostLabel}
        </Text>
        <Text style={[styles.actionText, { color: palette.accentText }]} maxFontSizeMultiplier={1.7}>
          {copy.inbox.review}
        </Text>
      </View>
      {onPress ? null : (
        <FileWarning color={palette.faint} size={15} strokeWidth={1.8} style={styles.hiddenIcon} />
      )}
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
  kindRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 1,
  },
  time: {
    fontSize: 11,
    lineHeight: 16,
    flexShrink: 0,
  },
  title: {
    marginTop: spacing.md,
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  summary: {
    marginTop: spacing.xs,
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
  },
  footer: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  context: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  actionText: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '600',
    flexShrink: 0,
  },
  hiddenIcon: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    opacity: 0,
  },
});
