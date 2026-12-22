import { useState } from 'react';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Info,
  ShieldAlert,
  SquareTerminal,
} from 'lucide-react-native';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import { RichContentBlocks } from './RichContentBlocks';
import { sessionStageCopyFor } from './sessionCopy';
import type { SessionTranscriptItem } from './types';

export function SessionTranscriptItemView({
  item,
  initiallyExpanded = false,
}: {
  readonly item: SessionTranscriptItem;
  readonly initiallyExpanded?: boolean;
}) {
  const { palette, locale } = useAppShell();
  const copy = sessionStageCopyFor(locale);
  const [expanded, setExpanded] = useState(initiallyExpanded);

  if (item.kind === 'notice') {
    const tone =
      item.tone === 'danger'
        ? { background: palette.dangerSoft, foreground: palette.danger, Icon: ShieldAlert }
        : item.tone === 'warning'
          ? { background: palette.warningSoft, foreground: palette.warning, Icon: CircleAlert }
          : item.tone === 'success'
            ? { background: palette.successSoft, foreground: palette.success, Icon: CircleCheck }
            : { background: palette.infoSoft, foreground: palette.info, Icon: Info };
    const Icon = tone.Icon;
    return (
      <View
        accessibilityRole="alert"
        style={[
          styles.notice,
          { backgroundColor: tone.background, borderColor: tone.foreground },
        ]}
      >
        <Icon color={tone.foreground} size={17} strokeWidth={2} />
        <Text
          style={[styles.noticeText, { color: tone.foreground }]}
          maxFontSizeMultiplier={1.8}
        >
          {item.text}
        </Text>
      </View>
    );
  }

  if (item.kind === 'tool') {
    const statusLabel =
      item.status === 'running'
        ? copy.toolRunning
        : item.status === 'completed'
          ? copy.toolCompleted
          : copy.toolFailed;
    const statusColor =
      item.status === 'failed'
        ? palette.danger
        : item.status === 'running'
          ? palette.accentText
          : palette.success;
    const canExpand = item.output.length > 0;
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
      <View
        style={[
          styles.toolCard,
          { backgroundColor: palette.codeSurface, borderColor: palette.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded, disabled: !canExpand }}
          accessibilityLabel={`${item.toolName}. ${item.summary}`}
          disabled={!canExpand}
          onPress={() => setExpanded((value) => !value)}
          style={styles.toolHeader}
        >
          <SquareTerminal color={palette.cyan} size={17} strokeWidth={2} />
          <View style={styles.toolCopy}>
            <Text
              style={[styles.toolName, { color: palette.codeText }]}
              maxFontSizeMultiplier={1.8}
            >
              {item.toolName}
            </Text>
            <Text
              style={[styles.toolSummary, { color: palette.muted }]}
              maxFontSizeMultiplier={1.8}
            >
              {item.summary}
            </Text>
          </View>
          <Text
            style={[styles.toolStatus, { color: statusColor }]}
            maxFontSizeMultiplier={1.5}
          >
            {statusLabel}
          </Text>
          {canExpand ? (
            <View style={styles.expandControl}>
              <Chevron color={palette.accentText} size={16} strokeWidth={2} />
              <Text
                style={[styles.expandText, { color: palette.accentText }]}
                maxFontSizeMultiplier={1.6}
              >
                {expanded ? copy.hideDetails : copy.showDetails}
              </Text>
            </View>
          ) : null}
        </Pressable>
        {expanded && canExpand ? (
          <ScrollView
            nestedScrollEnabled
            showsVerticalScrollIndicator
            style={[styles.localScroll, { borderTopColor: palette.border }]}
            contentContainerStyle={styles.toolOutput}
          >
            <RichContentBlocks blocks={item.output} palette={palette} copy={copy} />
          </ScrollView>
        ) : null}
      </View>
    );
  }

  if (item.kind === 'reasoning') {
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
      <View
        style={[
          styles.reasoningCard,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`${copy.reasoningLabel}. ${item.title}`}
          onPress={() => setExpanded((value) => !value)}
          style={styles.reasoningHeader}
        >
          <Brain color={palette.muted} size={17} strokeWidth={1.9} />
          <View style={styles.reasoningCopy}>
            <Text
              style={[styles.reasoningTitle, { color: palette.textSecondary }]}
              maxFontSizeMultiplier={1.8}
            >
              {item.title}
            </Text>
            <Text
              style={[styles.reasoningMeta, { color: palette.faint }]}
              maxFontSizeMultiplier={1.6}
            >
              {item.authorLabel} · {item.timeLabel}
            </Text>
          </View>
          <View style={styles.expandControl}>
            <Chevron color={palette.muted} size={16} strokeWidth={2} />
            <Text
              style={[styles.expandText, { color: palette.muted }]}
              maxFontSizeMultiplier={1.6}
            >
              {expanded ? copy.hideReasoning : copy.showReasoning}
            </Text>
          </View>
        </Pressable>
        {expanded ? (
          <ScrollView
            nestedScrollEnabled
            showsVerticalScrollIndicator
            style={[styles.localScroll, { borderTopColor: palette.border }]}
            contentContainerStyle={styles.reasoningOutput}
          >
            <RichContentBlocks blocks={item.blocks} palette={palette} copy={copy} />
          </ScrollView>
        ) : null}
      </View>
    );
  }

  const isUser = item.role === 'user';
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
        <Text
          style={[styles.author, { color: isUser ? palette.accentText : palette.text }]}
          maxFontSizeMultiplier={1.7}
        >
          {item.authorLabel}
        </Text>
        <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
          {item.timeLabel}
        </Text>
      </View>
      <View style={styles.messageBlocks}>
        <RichContentBlocks blocks={item.blocks} palette={palette} copy={copy} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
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
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '700',
  },
  time: {
    fontSize: 11,
    lineHeight: 15,
  },
  messageBlocks: {
    marginTop: spacing.sm,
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
  toolStatus: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
    flexShrink: 0,
  },
  expandControl: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
  },
  expandText: {
    fontSize: typeScale.caption,
    fontWeight: '600',
  },
  localScroll: {
    maxHeight: 240,
    borderTopWidth: layout.hairline,
  },
  toolOutput: {
    padding: spacing.md,
  },
  reasoningCard: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  reasoningHeader: {
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  reasoningCopy: {
    flex: 1,
    minWidth: 0,
  },
  reasoningTitle: {
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '600',
  },
  reasoningMeta: {
    marginTop: 2,
    fontSize: 11,
    lineHeight: 15,
  },
  reasoningOutput: {
    padding: spacing.md,
  },
  notice: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  noticeText: {
    flex: 1,
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '500',
  },
});
