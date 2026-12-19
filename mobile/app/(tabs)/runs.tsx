import { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Activity, CircleHelp, CircleX, Clock3 } from 'lucide-react-native';
import { PressableRow, ScreenContainer, ScreenHeader, StateView, StatusPill } from '../../src/components/common';
import { demoData } from '../../src/fixtures/demoData';
import { contentStateFor, runStateLabels } from '../../src/domain/scenarios';
import { sortedRuns, summarizeRuns } from '../../src/domain/viewModels';
import { sessionRoute } from '../../src/domain/navigation';
import type { HostHealth, RunState } from '../../src/domain/types';
import { useAppShell } from '../../src/state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../src/theme/tokens';

const toneForState: Readonly<Record<RunState, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'>> = {
  running: 'accent',
  queued: 'neutral',
  'waiting-approval': 'warning',
  failed: 'danger',
  completed: 'success',
  'outcome-unknown': 'danger',
};

export default function RunsScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const state = contentStateFor(scenarioId);
  const runs = useMemo(() => sortedRuns(demoData.runs), []);
  const summary = useMemo(() => summarizeRuns(runs), [runs]);
  return (
    <ScreenContainer>
      <ScreenHeader title={copy.runs.title} subtitle={copy.runs.subtitle} />
      {state === 'loading' ? (
        <StateView kind="loading" title={copy.work.loadingTitle} body={copy.work.loadingBody} />
      ) : state === 'error' ? (
        <StateView kind="error" title={copy.work.errorTitle} body={copy.work.errorBody} />
      ) : state === 'empty' ? (
        <StateView kind="empty" title={copy.runs.emptyTitle} body={copy.runs.emptyBody} />
      ) : (
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <View style={styles.summaryRow}>
            <SummaryCell icon={Activity} label={copy.runs.active} value={summary.active} />
            <SummaryCell icon={Clock3} label={copy.runs.waiting} value={summary.waiting} />
            <SummaryCell icon={CircleX} label={copy.runs.failed} value={summary.failed} />
            <SummaryCell icon={CircleHelp} label={copy.runs.unknown} value={summary.unknown} />
          </View>
          <View style={styles.list}>
            {runs.map((run) => (
              <PressableRow
                key={run.id}
                onPress={run.sessionId ? () => router.push(sessionRoute(run.sessionId!)) : undefined}
                accessibilityLabel={`${run.title}, ${runStateLabels[run.state]}, host ${hostLabel(run.hostReachability)}`}
                testID={`run-${run.id}`}
              >
                <View style={styles.runTop}>
                  <StatusPill label={runStateLabels[run.state]} tone={toneForState[run.state]} />
                  <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
                    {run.updatedLabel}
                  </Text>
                </View>
                <Text style={[styles.runTitle, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
                  {run.title}
                </Text>
                <Text style={[styles.kind, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                  {run.kindLabel} · {run.workspaceLabel}
                </Text>
                <View style={[styles.separateMeta, { borderTopColor: palette.border }]}>
                  <Text style={[styles.metaLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
                    {copy.runs.task}: {runStateLabels[run.state]}
                  </Text>
                  <Text
                    style={[
                      styles.host,
                      { color: run.hostReachability === 'online' ? palette.success : palette.warning },
                    ]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {copy.runs.host}: {hostLabel(run.hostReachability)}
                  </Text>
                </View>
              </PressableRow>
            ))}
          </View>
        </ScrollView>
      )}
    </ScreenContainer>
  );
}

function hostLabel(health: HostHealth): string {
  return health === 'online' ? 'Online' : health === 'offline' ? 'Offline' : 'Degraded';
}

function SummaryCell({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Activity;
  label: string;
  value: number;
}) {
  const { palette } = useAppShell();
  return (
    <View
      accessibilityLabel={`${label}: ${value}`}
      style={[styles.summaryCell, { backgroundColor: palette.surface, borderColor: palette.border }]}
    >
      <Icon color={palette.accentText} size={17} strokeWidth={2} />
      <Text style={[styles.summaryValue, { color: palette.text }]} maxFontSizeMultiplier={1.6}>
        {value}
      </Text>
      <Text style={[styles.summaryLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.5}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  summaryRow: {
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    gap: spacing.sm,
  },
  summaryCell: {
    flex: 1,
    minWidth: 0,
    padding: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    alignItems: 'center',
    gap: 2,
  },
  summaryValue: {
    fontSize: typeScale.title,
    lineHeight: 24,
    fontWeight: '700',
  },
  summaryLabel: {
    fontSize: 11,
    lineHeight: 15,
    textAlign: 'center',
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.sm,
  },
  runTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  time: {
    fontSize: 11,
    lineHeight: 16,
  },
  runTitle: {
    marginTop: spacing.sm,
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  kind: {
    marginTop: 4,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  separateMeta: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  metaLabel: {
    fontSize: 11,
    lineHeight: 16,
  },
  host: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
});
