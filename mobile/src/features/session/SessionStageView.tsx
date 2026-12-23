import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useAppShell } from '../../state/AppShellContext';
import {
  ActionButton,
  InlineNotice,
  ProviderBadge,
  ScreenContainer,
  ScreenHeader,
  StateView,
  StatusPill,
} from '../../components/common';
import type { SessionStatus } from '../../domain/types';
import { spacing, typeScale } from '../../theme/tokens';
import { sessionStageCopyFor } from './sessionCopy';
import {
  sessionRouteStateCopy,
  sessionStageNotices,
  sessionStatusLabel,
} from './sessionMessages';
import type { SessionStageScreenModel } from './sessionScreenModel';
import type { SessionStageState } from './types';

function statusTone(
  status: SessionStatus,
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (status === 'running') return 'accent';
  if (status === 'waiting') return 'warning';
  if (status === 'completed') return 'success';
  if (status === 'failed' || status === 'outcome-unknown') return 'danger';
  return 'neutral';
}

export function SessionStageView({
  model,
  stageState,
  onBack,
  onReconnect,
  notice,
  transcriptReadOnly,
  inspectorAction,
  children,
}: {
  readonly model: SessionStageScreenModel;
  readonly stageState: SessionStageState;
  readonly onBack: () => void;
  readonly onReconnect: () => void | Promise<void>;
  readonly notice?: string | null;
  readonly transcriptReadOnly?: boolean;
  readonly inspectorAction?: ReactNode;
  readonly children?: ReactNode;
}) {
  const { palette, copy, locale } = useAppShell();
  const stageCopy = sessionStageCopyFor(locale);
  const showReadOnlyTranscript =
    transcriptReadOnly ?? !model.fixtureControls;

  if (model.phase !== 'ready' || !model.session) {
    const stateCopy = sessionRouteStateCopy(stageCopy, model) ?? {
      title: stageCopy.unavailableTitle,
      body: stageCopy.sourceUnavailableBody,
    };
    const stateKind =
      model.phase === 'loading'
        ? 'loading'
        : model.phase === 'offline'
          ? 'offline'
          : model.phase === 'not-found'
            ? 'empty'
            : 'error';
    const canReconnect =
      model.phase === 'offline' ||
      (model.phase === 'error' &&
        model.sourceReason !== 'incompatible' &&
        model.sourceReason !== 'unsupported' &&
        model.sourceReason !== 'permission-denied');
    return (
      <ScreenContainer edges={['top', 'bottom']}>
        <ScreenHeader
          title={stageCopy.unavailableTitle}
          backAction={{ label: copy.common.back, onPress: onBack }}
        />
        <StateView
          kind={stateKind}
          title={stateCopy.title}
          body={stateCopy.body}
          action={
            canReconnect ? (
              <ActionButton
                label={stageCopy.reconnect}
                compact
                variant="secondary"
                onPress={() => void onReconnect()}
                testID="reconnect-session"
              />
            ) : undefined
          }
        />
      </ScreenContainer>
    );
  }

  const session = model.session;
  const notices = sessionStageNotices(stageCopy, model, stageState);
  return (
    <ScreenContainer>
      <ScreenHeader
        title={session.title}
        subtitle={`${session.hostName} · ${session.workspaceName}`}
        backAction={{ label: copy.common.back, onPress: onBack }}
        right={model.fixtureControls ? inspectorAction : undefined}
      />
      <View style={styles.contextStrip}>
        <ProviderBadge provider={session.provider} label={session.providerLabel} />
        <StatusPill
          label={sessionStatusLabel(stageCopy, session.status)}
          tone={statusTone(session.status)}
        />
        <Text
          style={[styles.model, { color: palette.muted }]}
          maxFontSizeMultiplier={1.6}
        >
          {session.modelLabel}
        </Text>
        {showReadOnlyTranscript ? (
          <StatusPill label={stageCopy.readOnly} tone="neutral" />
        ) : null}
        {model.cached ? (
          <StatusPill label={stageCopy.cachedLabel} tone="warning" />
        ) : null}
        {model.resyncing ? (
          <StatusPill label={stageCopy.resyncingLabel} tone="accent" />
        ) : null}
      </View>

      {notices.map((stageNotice) => (
        <InlineNotice
          key={stageNotice.key}
          text={stageNotice.text}
          tone={stageNotice.tone}
          style={styles.banner}
        />
      ))}
      {notice ? (
        <InlineNotice text={notice} tone="info" style={styles.banner} />
      ) : null}
      {session.status === 'waiting' ? (
        <InlineNotice
          text={copy.session.approvalHint}
          tone="warning"
          style={styles.banner}
        />
      ) : null}
      {children}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  contextStrip: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  model: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    flexShrink: 1,
  },
  banner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
});
