import { useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import {
  Activity,
  CircleHelp,
  CircleX,
  Clock3,
  RefreshCw,
} from 'lucide-react-native';
import {
  ActionButton,
  IconButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
} from '../../components/common';
import { sessionRoute } from '../../domain/navigation';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../../theme/tokens';
import { DelegationSection } from './DelegationSection';
import { formatRelativeTimestamp, formatTemplate } from './presentation';
import {
  RUNS_TASK_FILTERS,
  filterRunsTasks,
  runsTaskFilterCounts,
  summarizeRunsTasks,
  type RunsTaskFilter,
} from './projection';
import { RunDetailModal } from './RunDetailModal';
import { SwarmSection } from './SwarmSection';
import { TaskCard } from './TaskCard';
import {
  INITIAL_RUNS_STATE,
  type RunsTaskItem,
} from './types';
import { useFixtureRuns } from './useFixtureRuns';

export function RunsScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const { state, refresh, reconnect } = useFixtureRuns(scenarioId);
  const [filter, setFilter] = useState<RunsTaskFilter>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const projection = state.projection ?? INITIAL_RUNS_STATE.projection;
  const now = useMemo(() => Date.now(), [state.phase, state.revision]);
  const tasks = projection?.tasks ?? [];
  const filteredTasks = useMemo(
    () => (projection ? filterRunsTasks(projection.tasks, { filter }) : []),
    [projection, filter],
  );
  const summary = useMemo(() => summarizeRunsTasks(tasks), [tasks]);
  const filterCounts = useMemo(() => runsTaskFilterCounts(tasks), [tasks]);
  const selectedTask =
    tasks.find((task) => task.id === selectedTaskId) ?? null;
  const busy =
    state.phase === 'loading' ||
    state.phase === 'resyncing' ||
    state.phase === 'disposed';

  const reconnectNow = () => {
    if (state.phase === 'offline' || state.phase === 'stale') {
      void reconnect();
    } else {
      void refresh();
    }
  };
  const closeDetails = () => setSelectedTaskId(null);
  const openSession = (task: RunsTaskItem) => {
    if (!task.conversationId) return;
    setSelectedTaskId(null);
    router.push(sessionRoute(task.conversationId));
  };
  const openInbox = () => {
    setSelectedTaskId(null);
    router.push('/inbox');
  };

  const taskCapability = projection?.capabilities.tasks ?? 'unsupported';
  const showList = Boolean(
    projection &&
      !['idle', 'loading', 'empty', 'error', 'unsupported', 'unknown', 'permission-denied'].includes(
        state.phase,
      ),
  );

  const listHeader = projection ? (
    <>
      {state.cached ? (
        <View style={styles.bannerRow}>
          <InlineNotice
            text={
              state.cachedAt
                ? formatTemplate(copy.runs.cachedAtLabel, {
                    value: formatRelativeTimestamp(
                      state.cachedAt,
                      now,
                      copy.runs.time,
                    ),
                  })
                : copy.runs.cachedLabel
            }
            tone="warning"
            style={styles.bannerNotice}
          />
          <ActionButton
            label={copy.runs.reconnect}
            onPress={reconnectNow}
            variant="secondary"
            compact
            disabled={busy}
            testID="runs-reconnect"
          />
        </View>
      ) : null}
      {state.phase === 'resyncing' ? (
        <View style={styles.singleNotice}>
          <InlineNotice text={copy.runs.resyncingLabel} tone="info" />
        </View>
      ) : null}

      <SectionHeader title={copy.runs.task} />
      {taskCapability === 'supported' ? (
        <>
          <View style={styles.summaryRow}>
            <SummaryCell
              icon={Activity}
              label={copy.runs.active}
              value={summary.active}
            />
            <SummaryCell
              icon={Clock3}
              label={copy.runs.waiting}
              value={summary.waiting}
            />
            <SummaryCell
              icon={CircleX}
              label={copy.runs.failed}
              value={summary.failed}
            />
            <SummaryCell
              icon={CircleHelp}
              label={copy.runs.unknown}
              value={summary.unknown}
            />
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityLabel={copy.runs.filtersTitle}
            contentContainerStyle={styles.filters}
          >
            {RUNS_TASK_FILTERS.map((candidate) => {
              const active = filter === candidate;
              return (
                <Pressable
                  key={candidate}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`${copy.runs.filter[candidate]}: ${filterCounts[candidate]}`}
                  onPress={() => setFilter(candidate)}
                  style={({ pressed }) => [
                    styles.filterChip,
                    {
                      backgroundColor: active
                        ? palette.surfaceSelected
                        : palette.surface,
                      borderColor: active ? palette.accent : palette.border,
                      opacity: pressed ? 0.78 : 1,
                    },
                  ]}
                  testID={`runs-filter-${candidate}`}
                >
                  <Text
                    style={[
                      styles.filterLabel,
                      { color: active ? palette.accentText : palette.text },
                    ]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {copy.runs.filter[candidate]}
                  </Text>
                  <Text
                    style={[styles.filterCount, { color: palette.muted }]}
                    maxFontSizeMultiplier={1.5}
                  >
                    {filterCounts[candidate]}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </>
      ) : (
        <View style={styles.singleNotice}>
          <InlineNotice
            text={
              taskCapability === 'unknown'
                ? copy.runs.taskCapabilityUnknown
                : copy.runs.taskCapabilityUnsupported
            }
            tone={taskCapability === 'unknown' ? 'warning' : 'info'}
          />
        </View>
      )}
    </>
  ) : undefined;

  const listFooter = projection ? (
    <>
      <DelegationSection
        capability={projection.capabilities.delegations}
        items={projection.delegations}
        now={now}
      />
      <SwarmSection
        capability={projection.capabilities.swarms}
        items={projection.swarms}
        now={now}
      />
    </>
  ) : undefined;

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.runs.title}
        subtitle={copy.runs.subtitle}
        right={
          <IconButton
            icon={RefreshCw}
            label={copy.runs.refresh}
            onPress={reconnectNow}
            disabled={busy}
          />
        }
      />

      {state.phase === 'idle' || (state.phase === 'loading' && !projection) ? (
        <StateView
          kind="loading"
          title={copy.runs.loadingTitle}
          body={copy.runs.loadingBody}
        />
      ) : state.phase === 'unsupported' ? (
        <StateView
          kind="error"
          title={copy.runs.unsupportedTitle}
          body={copy.runs.unsupportedBody}
        />
      ) : state.phase === 'unknown' ? (
        <StateView
          kind="error"
          title={copy.runs.capabilityUnknownTitle}
          body={copy.runs.capabilityUnknownBody}
          action={
            <ActionButton
              label={copy.runs.reload}
              onPress={reconnectNow}
              variant="secondary"
              compact
            />
          }
        />
      ) : state.phase === 'permission-denied' ? (
        <StateView
          kind="error"
          title={copy.runs.permissionTitle}
          body={copy.runs.permissionBody}
        />
      ) : state.phase === 'error' ? (
        <StateView
          kind="error"
          title={copy.runs.errorTitle}
          body={copy.runs.errorBody}
          action={
            <ActionButton
              label={copy.runs.reload}
              onPress={reconnectNow}
              variant="secondary"
              compact
            />
          }
        />
      ) : state.phase === 'empty' ? (
        <StateView
          kind="empty"
          title={copy.runs.emptyTitle}
          body={copy.runs.emptyBody}
        />
      ) : showList ? (
        <FlatList
          data={taskCapability === 'supported' ? filteredTasks : []}
          keyExtractor={(task) => task.id}
          renderItem={({ item }) => (
            <View style={styles.taskItem}>
              <TaskCard
                task={item}
                now={now}
                onPress={() => setSelectedTaskId(item.id)}
              />
            </View>
          )}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={
            taskCapability === 'supported' ? (
              <StateView
                kind="empty"
                title={copy.runs.noTasksTitle}
                body={copy.runs.noTasksBody}
              />
            ) : undefined
          }
          ListFooterComponent={listFooter}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          style={styles.flex}
        />
      ) : (
        <StateView
          kind="error"
          title={copy.runs.errorTitle}
          body={copy.runs.errorBody}
        />
      )}

      <RunDetailModal
        task={selectedTask}
        now={now}
        onClose={closeDetails}
        onOpenSession={openSession}
        onOpenApprovalInbox={openInbox}
      />
    </ScreenContainer>
  );
}

function SummaryCell({
  icon: Icon,
  label,
  value,
}: {
  readonly icon: typeof Activity;
  readonly label: string;
  readonly value: number;
}) {
  const { palette } = useAppShell();
  return (
    <View
      accessibilityLabel={`${label}: ${value}`}
      style={[
        styles.summaryCell,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <Icon color={palette.accentText} size={17} strokeWidth={2} />
      <Text
        style={[styles.summaryValue, { color: palette.text }]}
        maxFontSizeMultiplier={1.6}
      >
        {value}
      </Text>
      <Text
        style={[styles.summaryLabel, { color: palette.muted }]}
        maxFontSizeMultiplier={1.5}
      >
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xxxl,
  },
  bannerRow: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: spacing.sm,
  },
  bannerNotice: {
    flex: 1,
  },
  singleNotice: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  summaryRow: {
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  summaryCell: {
    flex: 1,
    minWidth: 72,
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
  filters: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    gap: spacing.sm,
  },
  filterChip: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderWidth: layout.hairline,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  filterLabel: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '600',
  },
  filterCount: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
  taskItem: {
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
});
