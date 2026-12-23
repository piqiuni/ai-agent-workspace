import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Plus, Search } from 'lucide-react-native';
import { ActionButton, ScreenContainer, ScreenHeader, SectionHeader, StateView } from '../../src/components/common';
import { AttentionCard } from '../../src/components/AttentionCard';
import { GatewayHeader } from '../../src/components/GatewayHeader';
import { WorkspaceTree } from '../../src/components/WorkspaceTree';
import { useGatewaySource } from '../../src/features/connect';
import { createMobileGatewaySource } from '../../src/features/session/connectGatewaySource';
import { useWorkController } from '../../src/features/work/useWorkController';
import { buildWorkScreenModel } from '../../src/features/work/workScreenModel';
import { filterHostGroups, sortedAttention } from '../../src/domain/viewModels';
import { sessionRoute } from '../../src/domain/navigation';
import { useAppShell } from '../../src/state/AppShellContext';
import { blockingWorkErrorCode } from '../../src/shared/sourceTerminal';
import { layout, radius, spacing, typeScale } from '../../src/theme/tokens';

export default function WorkScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const [query, setQuery] = useState('');
  const connectSource = useGatewaySource();
  const source = useMemo(
    () =>
      createMobileGatewaySource(connectSource, scenarioId, {
        requirement: 'work',
      }),
    [connectSource, scenarioId],
  );
  const ready = source.state === 'ready' ? source : null;
  const identity = source.state === 'ready' ? source.identity : source.previousIdentity;
  const work = useWorkController(ready?.work ?? null, identity);
  const workState = work.state;
  const model = useMemo(
    () => buildWorkScreenModel(source, workState),
    [source, workState],
  );

  useEffect(() => {
    if (source.state === 'not-ready') {
      if (source.reason === 'revoked' || source.reason === 'auth-rejected') work.revoke();
      else if (blockingWorkErrorCode(source.reason)) work.block(source.reason);
      else work.disconnect();
      return undefined;
    }
    if (!ready?.subscribeInvalidation) return undefined;
    return ready.subscribeInvalidation((event) => {
      if (event.reason === 'revoked' || event.reason === 'auth-rejected') work.revoke();
      else work.disconnect();
    });
  }, [ready, source, work.block, work.disconnect, work.revoke]);

  const hosts = useMemo(
    () => filterHostGroups(workState.hosts, query),
    [query, workState.hosts],
  );
  const prioritizedAttention = useMemo(
    () => sortedAttention(workState.attention).slice(0, 2),
    [workState.attention],
  );
  const openSession = (sessionId: string) => router.push(sessionRoute(sessionId));
  const openConnection = () => router.push('/connect');
  const reconnect = () => {
    if (ready) {
      void work.reconnect();
    } else {
      openConnection();
    }
  };
  const stateView =
    model.phase === 'loading'
      ? {
          kind: 'loading' as const,
          title: copy.work.loadingTitle,
          body: copy.work.loadingBody,
        }
      : model.phase === 'empty'
        ? {
            kind: 'empty' as const,
            title: copy.work.emptyTitle,
            body: copy.work.emptyBody,
          }
        : model.phase === 'offline'
          ? {
              kind: 'offline' as const,
              title: copy.work.offlineTitle,
              body: copy.work.offlineBody,
            }
          : model.phase === 'revoked'
            ? {
                kind: 'error' as const,
                title: copy.work.revokedTitle,
                body: copy.work.revokedBody,
              }
            : model.phase === 'permission-denied'
              ? {
                  kind: 'error' as const,
                  title: copy.work.permissionTitle,
                  body: copy.work.permissionBody,
                }
              : model.phase === 'unsupported'
                ? {
                    kind: 'error' as const,
                    title: copy.work.unsupportedTitle,
                    body: copy.work.unsupportedBody,
                  }
                : model.phase === 'incompatible'
                  ? {
                      kind: 'error' as const,
                      title: copy.work.incompatibleTitle,
                      body: copy.work.incompatibleBody,
                    }
                  : model.phase === 'unknown'
                    ? {
                        kind: 'error' as const,
                        title: copy.common.sourceUnknownTitle,
                        body: copy.common.sourceUnknownBody,
                      }
                  : model.phase === 'no-gateway'
                    ? {
                        kind: 'empty' as const,
                        title: copy.work.noGatewayTitle,
                        body: copy.work.noGatewayBody,
                      }
                    : {
                        kind: 'error' as const,
                        title: copy.work.errorTitle,
                        body: copy.work.errorBody,
                      };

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

      {model.phase !== 'ready' ? (
        <StateView
          kind={stateView.kind}
          title={stateView.title}
          body={stateView.body}
          action={
            model.phase !== 'loading' && model.phase !== 'permission-denied' ? (
              <ActionButton
                label={copy.connect.retry}
                compact
                variant="secondary"
                onPress={reconnect}
                testID="reconnect-work"
              />
            ) : undefined
          }
        />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          <GatewayHeader />

          {model.cached ? (
            <View style={styles.offlineRow}>
              <Text
                style={[styles.cacheNote, { color: palette.warning }]}
                maxFontSizeMultiplier={1.7}
              >
                {copy.work.cachedLabel}
              </Text>
              <ActionButton
                label={copy.connect.retry}
                compact
                onPress={reconnect}
                testID="reconnect-work"
              />
            </View>
          ) : null}
          {model.resyncing ? (
            <Text
              style={[styles.cacheNote, styles.resyncNote, { color: palette.muted }]}
              maxFontSizeMultiplier={1.7}
            >
              {copy.work.resyncLabel}
            </Text>
          ) : null}

          <SectionHeader
            title={copy.work.attention}
            detail={`${workState.attention.length} items`}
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

          <SectionHeader title={copy.work.projects} detail={`${workState.hosts.length} hosts`} />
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
    fontSize: typeScale.caption,
    lineHeight: 18,
    flex: 1,
  },
  resyncNote: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  offlineRow: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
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
