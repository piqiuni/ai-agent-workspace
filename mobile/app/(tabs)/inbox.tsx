import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { AttentionCard } from '../../src/components/AttentionCard';
import { InlineNotice, ScreenContainer, ScreenHeader, StateView } from '../../src/components/common';
import { demoData } from '../../src/fixtures/demoData';
import { attentionByKind } from '../../src/domain/viewModels';
import { contentStateFor } from '../../src/domain/scenarios';
import { sessionRoute } from '../../src/domain/navigation';
import type { AttentionItem } from '../../src/domain/types';
import { useAppShell } from '../../src/state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../src/theme/tokens';

type Filter = 'all' | AttentionItem['kind'];

export default function InboxScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const [filter, setFilter] = useState<Filter>('all');
  const contentState = contentStateFor(scenarioId);
  const items = useMemo(() => attentionByKind(demoData.attention, filter), [filter]);
  const filters: Array<{ id: Filter; label: string }> = [
    { id: 'all', label: copy.inbox.all },
    { id: 'approval', label: copy.inbox.approval },
    { id: 'user-input', label: copy.inbox.input },
    { id: 'failure', label: copy.inbox.failure },
    { id: 'unknown', label: 'Check' },
  ];

  return (
    <ScreenContainer>
      <ScreenHeader title={copy.inbox.title} subtitle={copy.inbox.subtitle} />
      {scenarioId === 'offline' ? (
        <InlineNotice text={copy.work.cachedLabel} tone="warning" style={styles.notice} />
      ) : null}
      {contentState === 'loading' ? (
        <StateView kind="loading" title={copy.work.loadingTitle} body={copy.work.loadingBody} />
      ) : contentState === 'error' ? (
        <StateView kind="error" title={copy.work.errorTitle} body={copy.work.errorBody} />
      ) : contentState === 'empty' ? (
        <StateView kind="empty" title={copy.inbox.emptyTitle} body={copy.inbox.emptyBody} />
      ) : (
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
          >
            {filters.map((entry) => {
              const selected = filter === entry.id;
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={entry.label}
                  onPress={() => setFilter(entry.id)}
                  style={[
                    styles.filter,
                    {
                      minHeight: 44,
                      backgroundColor: selected ? palette.accentSoft : palette.surface,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.filterLabel,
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
          {items.length === 0 ? (
            <StateView
              kind="empty"
              title={copy.inbox.emptyTitle}
              body={copy.inbox.emptyBody}
            />
          ) : (
            <View style={styles.list}>
              {items.map((item) => (
                <AttentionCard
                  key={item.id}
                  item={item}
                  onPress={item.sessionId ? () => router.push(sessionRoute(item.sessionId!)) : undefined}
                />
              ))}
            </View>
          )}
        </ScrollView>
      )}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  notice: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  filterRow: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  filter: {
    minWidth: 64,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterLabel: {
    fontSize: typeScale.label,
    fontWeight: '600',
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    gap: spacing.sm,
  },
});
