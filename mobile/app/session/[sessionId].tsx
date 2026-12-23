import { useMemo, useState } from 'react';
import { Platform, StyleSheet } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { PanelRight } from 'lucide-react-native';
import {
  IconButton,
  InlineNotice,
} from '../../src/components/common';
import { decodeSessionId } from '../../src/domain/navigation';
import { useAppShell } from '../../src/state/AppShellContext';
import { ComposerKeyboardFrame } from '../../src/features/composer/ComposerKeyboardFrame';
import { ComposerPanel } from '../../src/features/composer/ComposerPanel';
import {
  COMPOSER_KEYBOARD_CONTRACT,
  keyboardDismissModeFor,
} from '../../src/features/composer/keyboardContract';
import { useRealComposer } from '../../src/features/composer/useRealComposer';
import { useGatewaySource } from '../../src/features/connect';
import { createMobileGatewaySource } from '../../src/features/session/connectGatewaySource';
import { sessionStageCopyFor } from '../../src/features/session/sessionCopy';
import { buildSessionStageScreenModel } from '../../src/features/session/sessionScreenModel';
import { SessionStageView } from '../../src/features/session/SessionStageView';
import { SessionTranscriptView } from '../../src/features/session/SessionTranscriptView';
import { useSessionStageSource } from '../../src/features/session/useSessionStageSource';
import { spacing } from '../../src/theme/tokens';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';
import { DemoSessionInspectorSheet } from '@sovrel-mobile-demo/ui';

export default function SessionScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ sessionId?: string | string[] }>();
  const { copy, locale, scenarioId } = useAppShell();
  const sessionId = decodeSessionId(params.sessionId);
  const connectSource = useGatewaySource();
  const source = useMemo(
    () =>
      createMobileGatewaySource(connectSource, scenarioId, {
        requirement: 'session',
      }),
    [connectSource, scenarioId],
  );
  const {
    workState,
    session,
    stageState,
    reconnect: reconnectSource,
    refresh,
    loadOlder,
  } = useSessionStageSource(source, sessionId);
  const model = useMemo(
    () =>
      buildSessionStageScreenModel({
        sessionId,
        source,
        workState,
        stageState,
      }),
    [sessionId, source, workState, stageState],
  );
  const fixtureControls =
    model.fixtureControls && model.phase === 'ready' && session !== null;
  const { state: composerState, controller: composerController } =
    demoRuntime.useDemoComposer(
      fixtureControls,
      fixtureControls ? session : null,
      scenarioId,
    );
  const {
    state: realComposerState,
    controller: realComposerController,
  } = useRealComposer(source, sessionId);
  const realComposerReady =
    model.phase === 'ready' &&
    session !== null &&
    source.state === 'ready' &&
    !source.fixtureControls &&
    source.composerTransport !== undefined;
  const activeComposerState = realComposerReady
    ? realComposerState
    : fixtureControls
      ? composerState
      : null;
  const activeComposerController = realComposerReady
    ? realComposerController
    : fixtureControls
      ? composerController
      : null;
  const composerAvailable = Boolean(activeComposerState && activeComposerController);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const stageCopy = sessionStageCopyFor(locale);
  const reconnect = () => {
    if (source.state === 'ready') void reconnectSource();
    else router.push('/connect');
  };

  const stageFrame =
    model.phase === 'ready' && session ? (
      <ComposerKeyboardFrame
        composer={
          composerAvailable && activeComposerState ? (
            <ComposerPanel
              controller={activeComposerController}
              state={activeComposerState}
              onOpenNewTask={() => router.push('/compose')}
            />
          ) : (
            <InlineNotice
              text={stageCopy.realModeUnavailable}
              tone="info"
              style={styles.realModeComposer}
            />
          )
        }
      >
        <SessionTranscriptView
          state={stageState}
          onLoadOlder={loadOlder}
          onRetry={refresh}
          keyboardShouldPersistTaps={COMPOSER_KEYBOARD_CONTRACT.keyboardShouldPersistTaps}
          keyboardDismissMode={keyboardDismissModeFor(Platform.OS)}
        />
      </ComposerKeyboardFrame>
    ) : null;

  return (
    <>
      <SessionStageView
        model={model}
        stageState={stageState}
        onBack={() => router.back()}
        onReconnect={reconnect}
        notice={notice}
        transcriptReadOnly={!composerAvailable}
        inspectorAction={
          fixtureControls ? (
            <IconButton
              icon={PanelRight}
              label={copy.session.inspector}
              onPress={() => setInspectorOpen(true)}
            />
          ) : undefined
        }
      >
        {stageFrame}
      </SessionStageView>
      {fixtureControls && session ? (
        <DemoSessionInspectorSheet
          visible={inspectorOpen}
          sessionId={session.id}
          scenarioId={scenarioId}
          onNotice={setNotice}
          onClose={() => setInspectorOpen(false)}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  realModeComposer: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.md,
  },
});
