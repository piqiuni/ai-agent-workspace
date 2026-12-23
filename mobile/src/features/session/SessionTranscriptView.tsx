import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from 'react-native';
import { ArrowDown } from 'lucide-react-native';
import {
  ActionButton,
  StateView,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import { sessionStageCopyFor } from './sessionCopy';
import { SessionTranscriptItemView } from './SessionTranscriptItemView';
import { sessionTranscriptErrorCopy } from './sessionMessages';
import {
  MAX_SESSION_ITEMS,
  type SessionStageState,
  type SessionTranscriptItem,
} from './types';

const NEAR_BOTTOM_THRESHOLD = 120;

export function shouldShowJumpToLatest(
  contentOffsetY: number,
  contentHeight: number,
  viewportHeight: number,
): boolean {
  return contentHeight - (contentOffsetY + viewportHeight) > NEAR_BOTTOM_THRESHOLD;
}

export function SessionTranscriptView({
  state,
  onLoadOlder,
  onRetry,
  keyboardShouldPersistTaps,
  keyboardDismissMode,
}: {
  readonly state: SessionStageState;
  readonly onLoadOlder: () => void | Promise<void>;
  readonly onRetry: () => void | Promise<void>;
  readonly keyboardShouldPersistTaps: ScrollViewProps['keyboardShouldPersistTaps'];
  readonly keyboardDismissMode: ScrollViewProps['keyboardDismissMode'];
}) {
  const { palette, locale } = useAppShell();
  const copy = sessionStageCopyFor(locale);
  const listRef = useRef<FlatList<SessionTranscriptItem>>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const scrollToLatest = () => {
    listRef.current?.scrollToEnd({ animated: true });
    setShowJumpToLatest(false);
  };

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    setShowJumpToLatest(
      shouldShowJumpToLatest(
        contentOffset.y,
        contentSize.height,
        layoutMeasurement.height,
      ),
    );
  };

  if (state.phase === 'idle' || state.phase === 'loading') {
    return (
      <StateView kind="loading" title={copy.loadingTitle} body={copy.loadingBody} />
    );
  }
  if (state.phase === 'error' || state.phase === 'disposed') {
    const errorCopy = sessionTranscriptErrorCopy(copy, state.errorCode);
    const retryable =
      state.errorCode !== 'permission_denied' &&
      state.errorCode !== 'unsupported' &&
      state.errorCode !== 'incompatible';
    return (
      <StateView
        kind="error"
        title={errorCopy.title}
        body={errorCopy.body}
        action={
          retryable ? (
            <ActionButton
              label={copy.retry}
              compact
              variant="secondary"
              onPress={() => void onRetry()}
              testID="retry-session-snapshot"
            />
          ) : undefined
        }
      />
    );
  }
  if (state.phase === 'revoked') {
    return <StateView kind="error" title={copy.revokedTitle} body={copy.revokedBody} />;
  }

  const historyFull = state.items.length >= MAX_SESSION_ITEMS;
  const header =
    state.olderPageToken && !historyFull ? (
      state.loadingOlder ? (
        <View style={styles.historyRow}>
          <ActivityIndicator color={palette.accentText} size="small" />
          <Text
            style={[styles.historyText, { color: palette.muted }]}
            maxFontSizeMultiplier={1.7}
          >
            {copy.loadingEarlier}
          </Text>
        </View>
      ) : (
        <ActionButton
          label={copy.loadEarlier}
          compact
          variant="secondary"
          onPress={() => void onLoadOlder()}
          testID="load-earlier-messages"
        />
      )
    ) : historyFull ? (
      <Text
        style={[styles.historyText, { color: palette.faint }]}
        maxFontSizeMultiplier={1.7}
      >
        {copy.historyWindowLimited}
      </Text>
    ) : null;

  return (
    <View style={styles.root}>
      <FlatList
        ref={listRef}
        testID="session-transcript-list"
        data={state.items}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <SessionTranscriptItemView item={item} />}
        contentContainerStyle={[
          styles.content,
          state.items.length === 0 && styles.emptyContent,
        ]}
        ListHeaderComponent={header ?? undefined}
        ListEmptyComponent={
          <StateView kind="empty" title={copy.emptyTitle} body={copy.emptyBody} />
        }
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        keyboardShouldPersistTaps={keyboardShouldPersistTaps}
        keyboardDismissMode={keyboardDismissMode}
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={5}
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        onScroll={handleScroll}
        scrollEventThrottle={100}
        showsVerticalScrollIndicator={false}
      />
      {showJumpToLatest ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copy.jumpLatest}
          onPress={scrollToLatest}
          style={[styles.jumpButton, { backgroundColor: palette.accentStrong }]}
          testID="jump-to-latest"
        >
          <ArrowDown color={palette.inverseText} size={16} strokeWidth={2.2} />
          <Text
            style={[styles.jumpText, { color: palette.inverseText }]}
            maxFontSizeMultiplier={1.6}
          >
            {copy.jumpLatest}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  content: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
  },
  emptyContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  separator: {
    height: spacing.md,
  },
  historyRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  historyText: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    textAlign: 'center',
  },
  jumpButton: {
    position: 'absolute',
    right: spacing.lg,
    bottom: spacing.md,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  jumpText: {
    fontSize: typeScale.caption,
    lineHeight: 17,
    fontWeight: '700',
  },
});
