import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Plus, Search } from 'lucide-react-native';
import { ActionButton, ScreenContainer, ScreenHeader, SectionHeader, StateView } from '../../src/components/common';
import { AttentionCard } from '../../src/components/AttentionCard';
import { GatewayHeader } from '../../src/components/GatewayHeader';
import { WorkspaceTree } from '../../src/components/WorkspaceTree';
import { demoData } from '../../src/fixtures/demoData';
import { contentStateFor, scenarioById } from '../../src/domain/scenarios';
import { filterHostGroups, sortedAttention } from '../../src/domain/viewModels';
import { sessionRoute } from '../../src/domain/navigation';
import { useAppShell } from '../../src/state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../src/theme/tokens';

export default function WorkScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const [query, setQuery] = useState('');
  const contentState = contentStateFor(scenarioId);
  const scenario = scenarioById(scenarioId);
  const hosts = useMemo(() => filterHostGroups(demoData.hosts, query), [query]);
  const prioritizedAttention = useMemo(() => sortedAttention(demoData.attention).slice(0, 2), []);
  const openSession = (sessionId: string) => router.push(sessionRoute(sessionId));

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.work.title}
        subtitle={copy.work.subtitle}
        right={
          <ActionButton
            label={copy.common.newTask}
            icon={Plus}
            compact
            onPress={() => router.push('/compose')}
            testID="new-task-action"
          />
        }
      />

      {contentState === 'loading' ? (
        <StateView kind="loading" title={copy.work.loadingTitle} body={copy.work.loadingBody} />
      ) : contentState === 'error' ? (
        <StateView kind="error" title={copy.work.errorTitle} body={copy.work.errorBody} />
      ) : contentState === 'empty' ? (
        <StateView kind="empty" title={copy.work.emptyTitle} body={copy.work.emptyBody} />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          <GatewayHeader />

          {scenario.id === 'offline' ? (
            <Text style={[styles.cacheNote, { color: palette.warning }]} maxFontSizeMultiplier={1.7}>
              {copy.work.cachedLabel}
            </Text>
          ) : null}

          <SectionHeader
            title={copy.work.attention}
            detail={`${demoData.attention.length} items`}
          />
          <View style={styles.list}>
            {prioritizedAttention.map((item) => (
              <AttentionCard
                key={item.id}
                item={item}
                onPress={item.sessionId ? () => openSession(item.sessionId!) : undefined}
              />
            ))}
          </View>

          <SectionHeader title={copy.work.projects} detail={`${demoData.hosts.length} hosts`} />
          <View
            style={[
              styles.searchBox,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Search color={palette.muted} size={18} strokeWidth={2} />
            <TextInput
              accessibilityLabel={copy.common.search}
              value={query}
              onChangeText={setQuery}
              placeholder={copy.common.search}
              placeholderTextColor={palette.faint}
              selectionColor={palette.accent}
              autoCorrect={false}
              returnKeyType="search"
              style={[styles.searchInput, { color: palette.text }]}
            />
          </View>

          {hosts.length === 0 ? (
            <StateView
              kind="empty"
              title={copy.work.noResults}
              body={copy.work.noResultsBody}
            />
          ) : (
            <WorkspaceTree hosts={hosts} onOpenSession={openSession} />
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
  cacheNote: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  list: {
    marginHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  searchBox: {
    marginHorizontal: spacing.lg,
    minHeight: 48,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 46,
    paddingVertical: spacing.sm,
    fontSize: typeScale.body,
  },
});
