import { StyleSheet, Text, View } from 'react-native';
import {
  InlineNotice,
  SectionHeader,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import {
  formatRelativeTimestamp,
  formatTemplate,
  providerDisplayLabel,
} from './presentation';
import { taskStateTone } from './projection';
import type {
  RunsCapabilityState,
  RunsDelegationItem,
} from './types';

export function DelegationSection({
  capability,
  items,
  now,
}: {
  readonly capability: RunsCapabilityState;
  readonly items: readonly RunsDelegationItem[];
  readonly now: number;
}) {
  const { palette, copy } = useAppShell();
  return (
    <View>
      <SectionHeader
        title={copy.runs.delegation.title}
        detail={copy.runs.delegation.subtitle}
      />
      {capability === 'unsupported' ? (
        <View style={styles.noticeWrap}>
          <InlineNotice
            text={copy.runs.delegationCapabilityUnsupported}
            tone="info"
          />
        </View>
      ) : capability === 'unknown' ? (
        <View style={styles.noticeWrap}>
          <InlineNotice
            text={copy.runs.delegationCapabilityUnknown}
            tone="warning"
          />
        </View>
      ) : items.length === 0 ? (
        <Text
          style={[styles.empty, { color: palette.muted }]}
          maxFontSizeMultiplier={1.8}
        >
          {copy.runs.delegation.empty}
        </Text>
      ) : (
        <View style={styles.list}>
          {items.map((item) => (
            <DelegationSummaryCard key={item.id} item={item} now={now} />
          ))}
          <Text
            style={[styles.readOnly, { color: palette.faint }]}
            maxFontSizeMultiplier={1.8}
          >
            {copy.runs.delegation.readOnlyNote}
          </Text>
        </View>
      )}
    </View>
  );
}

function DelegationSummaryCard({
  item,
  now,
}: {
  readonly item: RunsDelegationItem;
  readonly now: number;
}) {
  const { palette, copy } = useAppShell();
  const title = item.title ?? copy.runs.untitledTask;
  const provider = providerDisplayLabel(item.targetProvider) ?? copy.runs.providerNone;
  const stateLabel = copy.runs.states[item.state];
  const permission = copy.runs.delegation.permissionState[item.permission ?? 'unknown'];
  const round = item.round
    ? item.round.current === null
      ? copy.runs.delegation.roundPending
      : formatTemplate(copy.runs.delegation.roundValue, {
          current: item.round.current,
          limit: item.round.limit,
        })
    : null;
  const roundState = item.round
    ? copy.runs.delegation.roundState[item.round.state]
    : null;
  const updated = formatRelativeTimestamp(item.updatedAt, now, copy.runs.time);

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
      testID={`delegation-${item.id}`}
    >
      <View style={styles.topRow}>
        <StatusPill label={stateLabel} tone={taskStateTone(item.state)} />
        <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
          {updated}
        </Text>
      </View>
      <Text style={[styles.title, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {title}
      </Text>
      <Text style={[styles.target, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {copy.runs.delegation.target}: {provider} · {item.targetHostName} ·{' '}
        {item.targetWorkspaceLabel}
      </Text>
      <View style={[styles.metaGrid, { borderTopColor: palette.border }]}>
        <MetaLine
          label={copy.runs.delegation.queueState}
          value={copy.runs.delegation.queue[item.queueState]}
        />
        <MetaLine
          label={copy.runs.delegation.planState}
          value={copy.runs.delegation.plan[item.planState]}
        />
        <MetaLine label={copy.runs.delegation.permission} value={permission} />
        {round ? (
          <MetaLine
            label={copy.runs.delegation.round}
            value={roundState ? `${round} · ${roundState}` : round}
          />
        ) : null}
        <MetaLine
          label={copy.runs.delegation.summaryLabel}
          value={copy.runs.delegation.summaryStatus[item.summaryStatus]}
        />
      </View>
      {item.summaryText ? (
        <Text
          style={[styles.summary, { color: palette.textSecondary }]}
          maxFontSizeMultiplier={1.8}
        >
          {item.summaryText}
        </Text>
      ) : item.summaryStatus === 'available' ? (
        <Text
          style={[styles.summary, { color: palette.muted }]}
          maxFontSizeMultiplier={1.8}
        >
          {copy.runs.delegation.noSummary}
        </Text>
      ) : null}
      <View style={styles.counts}>
        {item.changedFileCount > 0 ? (
          <CountLabel
            text={formatTemplate(copy.runs.delegation.files, {
              value: item.changedFileCount,
            })}
          />
        ) : null}
        {item.testCount > 0 ? (
          <CountLabel
            text={formatTemplate(copy.runs.delegation.tests, {
              value: item.testCount,
            })}
          />
        ) : null}
        {item.blockedByDependencies > 0 ? (
          <CountLabel
            text={formatTemplate(copy.runs.delegation.blockers, {
              value: item.blockedByDependencies,
            })}
          />
        ) : null}
      </View>
    </View>
  );
}

function MetaLine({ label, value }: { readonly label: string; readonly value: string }) {
  const { palette } = useAppShell();
  return (
    <View style={styles.metaLine}>
      <Text style={[styles.metaLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
        {label}
      </Text>
      <Text style={[styles.metaValue, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
        {value}
      </Text>
    </View>
  );
}

function CountLabel({ text }: { readonly text: string }) {
  const { palette } = useAppShell();
  return (
    <Text
      style={[
        styles.count,
        { color: palette.muted, borderColor: palette.border },
      ]}
      maxFontSizeMultiplier={1.6}
    >
      {text}
    </Text>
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
  metaGrid: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    gap: spacing.xs,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  metaLabel: {
    fontSize: 11,
    lineHeight: 17,
    flexShrink: 1,
  },
  metaValue: {
    flex: 1,
    fontSize: 11,
    lineHeight: 17,
    fontWeight: '600',
    textAlign: 'right',
  },
  summary: {
    marginTop: spacing.sm,
    fontSize: typeScale.caption,
    lineHeight: 19,
  },
  counts: {
    marginTop: spacing.sm,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  count: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderWidth: layout.hairline,
    borderRadius: radius.pill,
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
  },
  readOnly: {
    paddingTop: spacing.xs,
    fontSize: 11,
    lineHeight: 17,
  },
});
