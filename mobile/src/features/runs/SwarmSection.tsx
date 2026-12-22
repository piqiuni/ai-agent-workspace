import { StyleSheet, Text, View } from 'react-native';
import {
  InlineNotice,
  SectionHeader,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import {
  layout,
  radius,
  spacing,
  typeScale,
  type SovrelPalette,
} from '../../theme/tokens';
import {
  formatRelativeTimestamp,
  formatTemplate,
} from './presentation';
import {
  swarmLifecycleTone,
  swarmMemberStateTone,
  type RunsTone,
} from './projection';
import type {
  RunsCapabilityState,
  RunsSwarmSummary,
} from './types';

function toneColor(palette: SovrelPalette, tone: RunsTone): string {
  if (tone === 'success') return palette.success;
  if (tone === 'warning') return palette.warning;
  if (tone === 'danger') return palette.danger;
  if (tone === 'accent') return palette.accentText;
  return palette.muted;
}

export function SwarmSection({
  capability,
  items,
  now,
}: {
  readonly capability: RunsCapabilityState;
  readonly items: readonly RunsSwarmSummary[];
  readonly now: number;
}) {
  const { palette, copy } = useAppShell();
  return (
    <View>
      <SectionHeader
        title={copy.runs.swarm.title}
        detail={copy.runs.swarm.subtitle}
      />
      {capability === 'unsupported' ? (
        <View style={styles.noticeWrap}>
          <InlineNotice text={copy.runs.swarm.unsupported} tone="info" />
        </View>
      ) : capability === 'unknown' ? (
        <View style={styles.noticeWrap}>
          <InlineNotice text={copy.runs.swarm.unknown} tone="warning" />
        </View>
      ) : items.length === 0 ? (
        <Text
          style={[styles.empty, { color: palette.muted }]}
          maxFontSizeMultiplier={1.8}
        >
          {copy.runs.swarm.empty}
        </Text>
      ) : (
        <View style={styles.list}>
          {items.map((item) => (
            <SwarmSummaryCard key={item.conversationId} item={item} now={now} />
          ))}
          <Text
            style={[styles.readOnly, { color: palette.faint }]}
            maxFontSizeMultiplier={1.8}
          >
            {copy.runs.swarm.readOnly}
          </Text>
        </View>
      )}
    </View>
  );
}

function SwarmSummaryCard({
  item,
  now,
}: {
  readonly item: RunsSwarmSummary;
  readonly now: number;
}) {
  const { palette, copy } = useAppShell();
  const title = item.title ?? copy.runs.swarm.untitled;
  const lifecycle = copy.runs.swarm.lifecycle[item.lifecycle];
  const updated =
    item.updatedAt === null
      ? null
      : formatRelativeTimestamp(item.updatedAt, now, copy.runs.time);
  const visibleMembers = item.members.slice(0, 4);
  const remainingMembers = Math.max(0, item.members.length - visibleMembers.length);

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
      testID={`swarm-${item.conversationId}`}
    >
      <View style={styles.topRow}>
        <StatusPill
          label={lifecycle}
          tone={swarmLifecycleTone(item.lifecycle)}
        />
        {updated ? (
          <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
            {updated}
          </Text>
        ) : null}
      </View>
      <Text style={[styles.title, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {title}
      </Text>
      <Text style={[styles.target, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {item.hostName} · {item.workspaceLabel}
      </Text>

      <View style={[styles.metrics, { borderTopColor: palette.border }]}>
        <Metric label={copy.runs.swarm.working} value={item.activeCount} />
        <Metric label={copy.runs.swarm.waiting} value={item.waitingCount} />
        <Metric label={copy.runs.swarm.stopped} value={item.stoppedCount} />
        <Metric label={copy.runs.swarm.total} value={item.totalMembers} />
        {item.killedCount > 0 ? (
          <Metric label={copy.runs.swarm.killed} value={item.killedCount} />
        ) : null}
        {item.unknownMemberCount > 0 ? (
          <Metric label={copy.runs.swarm.memberState.unknown} value={item.unknownMemberCount} />
        ) : null}
      </View>

      <View style={styles.planBlock}>
        <View style={styles.planHeader}>
          <Text
            style={[styles.planLabel, { color: palette.muted }]}
            maxFontSizeMultiplier={1.7}
          >
            {copy.runs.swarm.plan}
          </Text>
          <Text
            style={[styles.planValue, { color: palette.text }]}
            maxFontSizeMultiplier={1.7}
          >
            {formatTemplate(copy.runs.swarm.planValue, {
              done: item.planDone,
              total: item.planTotal,
            })}
          </Text>
        </View>
        <View
          accessibilityRole="progressbar"
          accessibilityLabel={copy.runs.swarm.plan}
          accessibilityValue={{ min: 0, max: 100, now: item.planPercent }}
          style={[styles.progressTrack, { backgroundColor: palette.canvasMuted }]}
        >
          <View
            style={[
              styles.progressFill,
              {
                width: `${item.planPercent}%`,
                backgroundColor: palette.accent,
              },
            ]}
          />
        </View>
      </View>

      {visibleMembers.length > 0 ? (
        <View style={[styles.members, { borderTopColor: palette.border }]}>
          <Text
            style={[styles.membersTitle, { color: palette.muted }]}
            maxFontSizeMultiplier={1.7}
          >
            {copy.runs.swarm.members}
          </Text>
          {visibleMembers.map((member) => {
            const memberTone = swarmMemberStateTone(member.state);
            return (
              <View key={member.name} style={styles.memberRow}>
                <View style={styles.memberHead}>
                  <View
                    style={[
                      styles.memberDot,
                      { backgroundColor: toneColor(palette, memberTone) },
                    ]}
                  />
                  <Text
                    style={[styles.memberName, { color: palette.text }]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {member.name}
                  </Text>
                  <Text
                    style={[
                      styles.memberState,
                      { color: toneColor(palette, memberTone) },
                    ]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {copy.runs.swarm.memberState[member.state]}
                  </Text>
                </View>
                <Text
                  style={[styles.memberMeta, { color: palette.muted }]}
                  maxFontSizeMultiplier={1.7}
                >
                  {copy.runs.swarm.memberRole[member.role]} ·{' '}
                  {member.model ?? copy.runs.swarm.modelUnknown} ·{' '}
                  {copy.runs.swarm.workspaceMode[member.workspaceMode]}
                </Text>
              </View>
            );
          })}
          {remainingMembers > 0 ? (
            <Text
              style={[styles.moreMembers, { color: palette.muted }]}
              maxFontSizeMultiplier={1.7}
            >
              {formatTemplate(copy.runs.swarm.memberMore, {
                value: remainingMembers,
              })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function Metric({ label, value }: { readonly label: string; readonly value: number }) {
  const { palette } = useAppShell();
  return (
    <View
      accessibilityLabel={`${label}: ${value}`}
      style={[
        styles.metric,
        { backgroundColor: palette.canvasMuted, borderColor: palette.border },
      ]}
    >
      <Text style={[styles.metricValue, { color: palette.text }]} maxFontSizeMultiplier={1.6}>
        {value}
      </Text>
      <Text style={[styles.metricLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.5}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  noticeWrap: {
    paddingHorizontal: spacing.lg,
  },
  empty: {
    marginHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
  },
  list: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  card: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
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
  target: {
    marginTop: 4,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  metrics: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  metric: {
    minWidth: 64,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderWidth: layout.hairline,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metricValue: {
    fontSize: typeScale.bodySmall,
    lineHeight: 18,
    fontWeight: '700',
  },
  metricLabel: {
    fontSize: 10,
    lineHeight: 14,
    textAlign: 'center',
  },
  planBlock: {
    marginTop: spacing.md,
    gap: spacing.xs,
  },
  planHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  planLabel: {
    fontSize: 11,
    lineHeight: 16,
  },
  planValue: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
  progressTrack: {
    height: 6,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  progressFill: {
    height: 6,
    borderRadius: radius.pill,
  },
  members: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    gap: spacing.sm,
  },
  membersTitle: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  memberRow: {
    gap: 2,
  },
  memberHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  memberDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  memberName: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '600',
  },
  memberState: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  memberMeta: {
    fontSize: 11,
    lineHeight: 16,
    paddingLeft: spacing.md,
  },
  moreMembers: {
    fontSize: 11,
    lineHeight: 16,
  },
  readOnly: {
    paddingTop: spacing.xs,
    fontSize: 11,
    lineHeight: 17,
  },
});
