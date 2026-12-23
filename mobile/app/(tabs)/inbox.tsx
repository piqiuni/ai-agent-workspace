import { useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { RefreshCw } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  StateView,
} from '../../src/components/common';
import { sessionRoute } from '../../src/domain/navigation';
import { useAppShell } from '../../src/state/AppShellContext';
import { useGatewaySource } from '../../src/features/connect';
import { InboxItemCard } from '../../src/features/inbox/InboxItemCard';
import { createInboxConfirmationProvider } from '../../src/features/inbox/confirmation';
import { createInboxOperationId } from '../../src/features/inbox/inboxController';
import { filterAndSortInboxItems, type InboxFilter } from '../../src/features/inbox/inboxView';
import type {
  InboxAction,
  InboxFormValue,
  MobileInboxItem,
} from '../../src/features/inbox/types';
import { useGatewayInbox } from '../../src/features/inbox/useGatewayInbox';
import { layout, radius, spacing, typeScale } from '../../src/theme/tokens';

type Message = {
  readonly text: string;
  readonly tone: 'info' | 'warning' | 'danger' | 'success';
};

export default function InboxScreen() {
  const router = useRouter();
  const { palette, copy, scenarioId } = useAppShell();
  const confirmation = useMemo(() => createInboxConfirmationProvider(copy), [copy]);
  const connectSource = useGatewaySource();
  const { state, controller, refresh } = useGatewayInbox(
    connectSource,
    scenarioId,
    confirmation,
  );
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [drafts, setDrafts] = useState<
    Record<string, Record<string, InboxFormValue>>
  >({});
  const [permissionChoices, setPermissionChoices] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<Message | null>(null);
  const items = useMemo(
    () => filterAndSortInboxItems(state.items, filter),
    [filter, state.items],
  );
  const filters: ReadonlyArray<{ readonly id: InboxFilter; readonly label: string }> = [
    { id: 'all', label: copy.inbox.all },
    { id: 'approval', label: copy.inbox.approval },
    { id: 'user-input', label: copy.inbox.input },
    { id: 'failure', label: copy.inbox.failure },
    { id: 'completion', label: copy.inbox.completion },
    { id: 'unknown', label: copy.inbox.unknown },
  ];
  const offline = state.phase === 'offline';
  const initiallyLoading =
    state.items.length === 0 && (state.phase === 'idle' || state.phase === 'loading');
  const initiallyOffline = state.items.length === 0 && offline;
  const initiallyFailed = state.items.length === 0 && state.phase === 'error';

  const reconnect = async () => {
    setMessage(null);
    if (connectSource.mode === 'real-not-ready') {
      router.push('/connect');
      return;
    }
    await refresh();
  };

  const errorPresentation =
    state.errorCode === 'permission_denied'
      ? {
          kind: 'error' as const,
          title: copy.work.permissionTitle,
          body: copy.work.permissionBody,
        }
      : state.errorCode === 'revoked' || state.errorCode === 'auth_rejected'
        ? {
            kind: 'error' as const,
            title: copy.work.revokedTitle,
            body: copy.work.revokedBody,
          }
        : state.errorCode === 'unsupported'
          ? {
              kind: 'error' as const,
              title: copy.work.unsupportedTitle,
              body: copy.work.unsupportedBody,
            }
          : state.errorCode === 'incompatible'
            ? {
                kind: 'error' as const,
                title: copy.work.incompatibleTitle,
                body: copy.work.incompatibleBody,
              }
            : state.errorCode === 'no_gateway'
              ? {
                  kind: 'empty' as const,
                  title: copy.work.noGatewayTitle,
                  body: copy.work.noGatewayBody,
                }
              : state.errorCode === 'inbox_unknown'
                ? {
                    kind: 'error' as const,
                    title: copy.common.sourceUnknownTitle,
                    body: copy.common.sourceUnknownBody,
                  }
              : {
                  kind: 'error' as const,
                  title: copy.inbox.errorTitle,
                  body: copy.inbox.errorBody,
                };

  const submit = async (item: MobileInboxItem, action: InboxAction) => {
    if (!controller) return;
    setMessage(null);
    let operationId: string;
    try {
      operationId = createInboxOperationId();
    } catch {
      setMessage({ text: copy.inbox.operationUnavailable, tone: 'danger' });
      return;
    }
    const result = await controller.submit({
      operationId,
      itemId: item.id,
      expectedRevision: item.revision,
      action,
      values: action === 'respond' ? drafts[item.id] ?? {} : {},
      ...(action === 'select'
        ? { optionId: permissionChoices[item.id] ?? '' }
        : {}),
    });
    if (result.ok) {
      setMessage(
        result.warning
          ? { text: copy.inbox.recoveryUnavailable, tone: 'danger' }
          : null,
      );
      setDrafts((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      setPermissionChoices((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      return;
    }
    if (result.warning) {
      setMessage({ text: copy.inbox.recoveryUnavailable, tone: 'danger' });
    } else if (result.reason === 'offline') {
      setMessage({ text: copy.inbox.offline, tone: 'warning' });
    } else if (result.reason === 'expired') {
      setMessage({ text: copy.inbox.expired, tone: 'warning' });
    } else if (result.reason === 'outcome_unknown') {
      setMessage({ text: copy.inbox.outcomeUnknown, tone: 'danger' });
    } else if (result.reason === 'confirmation_denied') {
      setMessage({ text: copy.inbox.confirmationDenied, tone: 'info' });
    } else if (result.reason === 'confirmation_unavailable') {
      setMessage({ text: copy.inbox.confirmationUnavailable, tone: 'warning' });
    } else if (result.reason === 'recovery_unavailable') {
      setMessage({ text: copy.inbox.recoveryUnavailable, tone: 'danger' });
    } else if (result.reason === 'snapshot_invalid') {
      setMessage({ text: copy.inbox.snapshotInvalid, tone: 'warning' });
    } else if (result.reason === 'item_not_open') {
      setMessage({ text: copy.inbox.itemChanged, tone: 'warning' });
    } else if (result.reason === 'action_not_allowed') {
      setMessage({ text: copy.inbox.actionNotAllowed, tone: 'warning' });
    } else if (result.reason === 'item_missing') {
      setMessage({ text: copy.inbox.itemMissing, tone: 'warning' });
    } else if (result.reason === 'form_invalid') {
      setMessage({ text: copy.inbox.formInvalid, tone: 'warning' });
    } else if (result.reason === 'operation_conflict') {
      setMessage({ text: copy.inbox.operationConflict, tone: 'danger' });
    } else {
      setMessage({ text: copy.inbox.actionFailed, tone: 'danger' });
    }
  };

  const updateValue = (itemId: string, fieldId: string, value: InboxFormValue) => {
    setDrafts((current) => ({
      ...current,
      [itemId]: { ...current[itemId], [fieldId]: value },
    }));
  };

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.inbox.title}
        subtitle={copy.inbox.subtitle}
        right={
          <ActionButton
            label={copy.connect.retry}
            icon={RefreshCw}
            variant="secondary"
            compact
            disabled={state.phase === 'loading' || state.actingItemId !== null}
            onPress={() => void reconnect()}
            testID="refresh-inbox"
          />
        }
      />
      {initiallyLoading ? (
        <StateView
          kind="loading"
          title={copy.inbox.loadingTitle}
          body={copy.inbox.loadingBody}
        />
      ) : initiallyOffline ? (
        <StateView
          kind="offline"
          title={copy.work.offlineTitle}
          body={copy.work.offlineBody}
          action={
            <ActionButton
              label={copy.connect.retry}
              icon={RefreshCw}
              onPress={() => void reconnect()}
              testID="reconnect-inbox"
            />
          }
        />
      ) : initiallyFailed ? (
        <StateView
          kind={errorPresentation.kind}
          title={errorPresentation.title}
          body={errorPresentation.body}
          action={
            <ActionButton
              label={copy.connect.retry}
              icon={RefreshCw}
              onPress={() => void reconnect()}
              testID="retry-inbox"
            />
          }
        />
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={10}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.content}
          >
            {offline ? (
              <View style={styles.noticeBlock}>
                <InlineNotice text={copy.inbox.offline} tone="warning" />
                <ActionButton
                  label={copy.connect.retry}
                  icon={RefreshCw}
                  variant="secondary"
                  compact
                  onPress={() => void reconnect()}
                  testID="reconnect-inbox"
                />
              </View>
            ) : null}
            {message ? (
              <InlineNotice text={message.text} tone={message.tone} style={styles.inlineNotice} />
            ) : state.errorCode === 'inbox_recovery_unavailable' ? (
              <InlineNotice
                text={copy.inbox.recoveryUnavailable}
                tone="danger"
                style={styles.inlineNotice}
              />
            ) : state.errorCode === 'outcome_unknown' ? (
              <InlineNotice
                text={copy.inbox.outcomeUnknown}
                tone="danger"
                style={styles.inlineNotice}
              />
            ) : state.errorCode === 'inbox_unavailable' && !offline ? (
              <InlineNotice
                text={copy.inbox.errorBody}
                tone="warning"
                style={styles.inlineNotice}
              />
            ) : state.phase === 'error' && state.items.length > 0 ? (
              <InlineNotice
                text={copy.inbox.staleSnapshot}
                tone="warning"
                style={styles.inlineNotice}
              />
            ) : null}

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
                    onPress={() => {
                      setFilter(entry.id);
                      setMessage(null);
                    }}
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

            {state.items.length === 0 ? (
              <StateView
                kind="empty"
                title={copy.inbox.emptyTitle}
                body={copy.inbox.emptyBody}
              />
            ) : items.length === 0 ? (
              <StateView
                kind="empty"
                title={copy.inbox.noMatchTitle}
                body={copy.inbox.noMatchBody}
              />
            ) : (
              <View style={styles.list}>
                {items.map((item) => (
                  <InboxItemCard
                    key={item.id}
                    item={item}
                    phase={state.phase}
                    values={drafts[item.id] ?? {}}
                    actionActive={
                      state.actingItemId !== null ||
                      state.errorCode === 'inbox_recovery_unavailable'
                    }
                    selectedOptionId={permissionChoices[item.id] ?? ''}
                    onAction={(action) => void submit(item, action)}
                    onOptionChange={(optionId) =>
                      setPermissionChoices((current) => ({
                        ...current,
                        [item.id]: optionId,
                      }))
                    }
                    onValueChange={(fieldId, value) => updateValue(item.id, fieldId, value)}
                    onOpenSession={() => {
                      if (item.sessionId) router.push(sessionRoute(item.sessionId));
                    }}
                  />
                ))}
              </View>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      )}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xxxl,
  },
  noticeBlock: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    gap: spacing.sm,
  },
  inlineNotice: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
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
