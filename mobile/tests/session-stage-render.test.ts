import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { before } from 'node:test';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { findSession } from '../src/domain/viewModels';
import { createFixtureSessionGateway } from '../src/features/session/fixtureGateway';
import type { GatewaySource } from '../src/features/session/gatewaySource';
import { sessionStageCopyFor } from '../src/features/session/sessionCopy';
import { buildSessionStageScreenModel } from '../src/features/session/sessionScreenModel';
import { SessionController } from '../src/features/session/sessionController';
import {
  createInitialSessionState,
  snapshotToState,
} from '../src/features/session/sessionState';
import { parseSessionSnapshot } from '../src/features/session/validation';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import { FIXTURE_GATEWAY_IDENTITY } from '../src/features/work/gatewayIdentity';
import { WorkController } from '../src/features/work/workController';
import { detectLocale } from '../src/i18n/copy';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');
const renderedStageCopy = sessionStageCopyFor(detectLocale());

const REACT_NATIVE_SHIM = `
import React from 'react';
function host(tag) {
  return function Host(props) {
    const { children, testID, accessibilityRole, accessibilityLabel, accessibilityState } = props;
    const output = {};
    if (testID) output['data-testid'] = testID;
    if (accessibilityRole) output.role = accessibilityRole;
    if (accessibilityLabel) output['aria-label'] = accessibilityLabel;
    if (accessibilityState && typeof accessibilityState.expanded === 'boolean') {
      output['data-expanded'] = String(accessibilityState.expanded);
    }
    if (accessibilityState && accessibilityState.disabled) output['data-disabled'] = 'true';
    return React.createElement(tag, output, children);
  };
}
export const View = host('div');
export const Text = host('span');
export const Pressable = host('button');
export const ScrollView = host('div');
export const TextInput = host('input');
export const Image = host('div');
export const StyleSheet = {
  create: (styles) => styles,
  absoluteFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
};
export const Platform = { OS: 'web' };
export function useColorScheme() { return 'dark'; }
export function ActivityIndicator({ accessibilityLabel }) {
  return React.createElement('span', { role: 'progressbar', 'aria-label': accessibilityLabel });
}
export function KeyboardAvoidingView({ children }) {
  return React.createElement('div', null, children);
}
export function Modal({ visible, children }) {
  return visible ? React.createElement('div', null, children) : null;
}
export function FlatList(props) {
  const {
    data = [],
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListEmptyComponent,
    testID,
    initialNumToRender,
    maxToRenderPerBatch,
    windowSize,
    maintainVisibleContentPosition,
  } = props;
  const header =
    typeof ListHeaderComponent === 'function'
      ? React.createElement(ListHeaderComponent)
      : ListHeaderComponent;
  const body =
    data.length > 0
      ? data.map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: keyExtractor ? keyExtractor(item, index) : String(index) },
            renderItem({ item, index }),
          ),
        )
      : ListEmptyComponent;
  return React.createElement(
    'div',
    {
      'data-testid': testID,
      'data-initial-num': initialNumToRender,
      'data-batch': maxToRenderPerBatch,
      'data-window': windowSize,
      'data-maintain-visible': maintainVisibleContentPosition ? 'true' : 'false',
    },
    header,
    body,
  );
}
`;

const SAFE_AREA_SHIM = `
import React from 'react';
export function SafeAreaView({ children }) {
  return React.createElement('div', null, children);
}
`;

const LUCIDE_SHIM = `
import React from 'react';
function Icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}
export const ArrowDown = Icon;
export const Brain = Icon;
export const ChevronDown = Icon;
export const ChevronRight = Icon;
export const CircleAlert = Icon;
export const CircleCheck = Icon;
export const CloudOff = Icon;
export const Film = Icon;
export const FileText = Icon;
export const Image = Icon;
export const Inbox = Icon;
export const Info = Icon;
export const LoaderCircle = Icon;
export const ShieldAlert = Icon;
export const SquareTerminal = Icon;
export const Volume2 = Icon;
export const WifiOff = Icon;
export const X = Icon;
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native') {
      return { url: 'sovrel-test:react-native', shortCircuit: true };
    }
    if (specifier === 'react-native-safe-area-context') {
      return { url: 'sovrel-test:safe-area', shortCircuit: true };
    }
    if (specifier === 'lucide-react-native') {
      return { url: 'sovrel-test:lucide', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'sovrel-test:react-native') {
      return { format: 'module', source: REACT_NATIVE_SHIM, shortCircuit: true };
    }
    if (url === 'sovrel-test:safe-area') {
      return { format: 'module', source: SAFE_AREA_SHIM, shortCircuit: true };
    }
    if (url === 'sovrel-test:lucide') {
      return { format: 'module', source: LUCIDE_SHIM, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

let React: typeof import('react');
let renderToStaticMarkup: typeof import('react-dom/server')['renderToStaticMarkup'];
let AppShellProvider: typeof import('../src/state/AppShellContext')['AppShellProvider'];
let SessionGatewaySourceProvider: typeof import('../src/features/session/GatewaySourceContext')['SessionGatewaySourceProvider'];
let useMobileGatewaySource: typeof import('../src/features/session/GatewaySourceContext')['useMobileGatewaySource'];
let NO_PROVIDER_GATEWAY_SOURCE: typeof import('../src/features/session/GatewaySourceContext')['NO_PROVIDER_GATEWAY_SOURCE'];
let SessionStageView: typeof import('../src/features/session/SessionStageView')['SessionStageView'];
let SessionTranscriptView: typeof import('../src/features/session/SessionTranscriptView')['SessionTranscriptView'];
let SessionTranscriptItemView: typeof import('../src/features/session/SessionTranscriptItemView')['SessionTranscriptItemView'];

before(async () => {
  React = await import('react');
  ({ renderToStaticMarkup } = await import('react-dom/server'));
  ({ AppShellProvider } = await import('../src/state/AppShellContext'));
  ({
    NO_PROVIDER_GATEWAY_SOURCE,
    SessionGatewaySourceProvider,
    useMobileGatewaySource,
  } = await import('../src/features/session/GatewaySourceContext'));
  ({ SessionStageView } = await import('../src/features/session/SessionStageView'));
  ({ SessionTranscriptView } = await import(
    '../src/features/session/SessionTranscriptView'
  ));
  ({ SessionTranscriptItemView } = await import(
    '../src/features/session/SessionTranscriptItemView'
  ));
});

function render(node: import('react').ReactNode): string {
  return renderToStaticMarkup(React.createElement(AppShellProvider, null, node));
}

async function readyFixtureStates() {
  const work = new WorkController(
    createFixtureWorkGateway('ready'),
    FIXTURE_GATEWAY_IDENTITY,
  );
  await work.start();
  const session = findSession(work.getState().hosts, 'session-mobile');
  assert.ok(session);
  const gateway = createFixtureSessionGateway('ready');
  const raw = await gateway.fetchSnapshot({ sessionId: session.id, cursor: null });
  const snapshot = parseSessionSnapshot(raw, session.id);
  assert.ok(snapshot);
  const stageState = snapshotToState(raw, session.id, FIXTURE_GATEWAY_IDENTITY);
  assert.ok(stageState);
  const source: GatewaySource = {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway('ready'),
    session: gateway,
    fixtureControls: true,
  };
  const model = buildSessionStageScreenModel({
    sessionId: session.id,
    source,
    workState: work.getState(),
    stageState,
  });
  return { work, session, gateway, raw, snapshot, stageState, source, model };
}

function transcript(state: Awaited<ReturnType<typeof readyFixtureStates>>['stageState']) {
  return React.createElement(SessionTranscriptView, {
    state,
    onLoadOlder: () => undefined,
    onRetry: () => undefined,
    keyboardShouldPersistTaps: 'handled',
    keyboardDismissMode: 'none',
  });
}

test('SessionStageView renders the real transcript stage, collapsed tools, and virtualized list props', async () => {
  const fixture = await readyFixtureStates();
  const html = render(
    React.createElement(
      SessionStageView,
      {
        model: fixture.model,
        stageState: fixture.stageState,
        onBack: () => undefined,
        onReconnect: () => undefined,
        inspectorAction: React.createElement('button', { 'aria-label': 'Inspector' }, 'Inspector'),
      },
      transcript(fixture.stageState),
    ),
  );
  assert.match(html, /Native mobile shell and protocol/);
  assert.match(html, /Studio PC · sovrel-core/);
  assert.match(html, /Codex/);
  assert.ok(html.includes(renderedStageCopy.status.waiting));
  assert.match(html, /resumable session stage/);
  assert.match(html, /Inspect ADR 0037 and ADR 0038/);
  assert.doesNotMatch(html, /treat any event as authoritative/);
  assert.ok(html.includes(renderedStageCopy.loadEarlier));
  assert.match(html, /data-testid="session-transcript-list"/);
  assert.match(html, /data-initial-num="16"/);
  assert.match(html, /data-batch="12"/);
  assert.match(html, /data-window="5"/);
  assert.match(html, /data-maintain-visible="true"/);
  assert.match(html, /aria-label="Inspector"/);
  assert.match(html, /data-expanded="false"/);
  await fixture.work.dispose();
});

test('tool and reasoning content stay collapsed by default and render rich blocks when expanded', async () => {
  const fixture = await readyFixtureStates();
  const tool = fixture.stageState.items.find((item) => item.kind === 'tool');
  const reasoning = fixture.stageState.items.find((item) => item.kind === 'reasoning');
  assert.ok(tool);
  assert.ok(reasoning);

  const collapsedTool = render(
    React.createElement(SessionTranscriptItemView, { item: tool }),
  );
  assert.match(collapsedTool, /read_file/);
  assert.doesNotMatch(collapsedTool, /treat any event as authoritative/);

  const expandedTool = render(
    React.createElement(SessionTranscriptItemView, { item: tool, initiallyExpanded: true }),
  );
  assert.match(expandedTool, /treat any event as authoritative/);
  assert.match(expandedTool, /Session stream recovery/);
  assert.match(expandedTool, /data-expanded="true"/);

  const collapsedReasoning = render(
    React.createElement(SessionTranscriptItemView, { item: reasoning }),
  );
  assert.doesNotMatch(collapsedReasoning, /Keep the last confirmed window visible/);
  const expandedReasoning = render(
    React.createElement(SessionTranscriptItemView, {
      item: reasoning,
      initiallyExpanded: true,
    }),
  );
  assert.match(expandedReasoning, /Keep the last confirmed window visible/);
  await fixture.work.dispose();
});

test('session stage renders cached offline, resyncing, empty, error, and revoked states distinctly', async () => {
  const offlineWork = new WorkController(
    createFixtureWorkGateway('offline'),
    FIXTURE_GATEWAY_IDENTITY,
  );
  await offlineWork.start();
  const offlineSession = findSession(offlineWork.getState().hosts, 'session-mobile');
  assert.ok(offlineSession);
  const offlineStage = new SessionController(
    createFixtureSessionGateway('offline'),
    offlineSession.id,
    FIXTURE_GATEWAY_IDENTITY,
  );
  await offlineStage.start();
  const source: GatewaySource = {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway('offline'),
    session: createFixtureSessionGateway('offline'),
    fixtureControls: true,
  };
  const offlineModel = buildSessionStageScreenModel({
    sessionId: offlineSession.id,
    source,
    workState: offlineWork.getState(),
    stageState: offlineStage.getState(),
  });
  const offlineHtml = render(
    React.createElement(
      SessionStageView,
      {
        model: offlineModel,
        stageState: offlineStage.getState(),
        onBack: () => undefined,
        onReconnect: () => undefined,
      },
      transcript(offlineStage.getState()),
    ),
  );
  assert.ok(offlineHtml.includes(renderedStageCopy.offlineNotice));
  assert.ok(offlineHtml.includes(renderedStageCopy.cachedLabel));
  assert.match(offlineHtml, /resumable session stage/);
  assert.doesNotMatch(offlineHtml, /Session is offline/);

  const resyncingState = {
    ...offlineStage.getState(),
    phase: 'resyncing' as const,
    errorCode: 'event_gap' as const,
  };
  const resyncModel = buildSessionStageScreenModel({
    sessionId: offlineSession.id,
    source,
    workState: offlineWork.getState(),
    stageState: resyncingState,
  });
  const resyncHtml = render(
    React.createElement(
      SessionStageView,
      {
        model: resyncModel,
        stageState: resyncingState,
        onBack: () => undefined,
        onReconnect: () => undefined,
      },
      transcript(resyncingState),
    ),
  );
  assert.ok(resyncHtml.includes(renderedStageCopy.gapNotice));
  assert.match(resyncHtml, /resumable session stage/);

  const emptyRaw = await createFixtureSessionGateway('empty').fetchSnapshot({
    sessionId: 'session-mobile',
    cursor: null,
  });
  const emptyState = snapshotToState(
    emptyRaw,
    'session-mobile',
    FIXTURE_GATEWAY_IDENTITY,
  );
  assert.ok(emptyState);
  const readyWork = new WorkController(
    createFixtureWorkGateway('ready'),
    FIXTURE_GATEWAY_IDENTITY,
  );
  await readyWork.start();
  const readySource: GatewaySource = {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway('ready'),
    session: createFixtureSessionGateway('empty'),
    fixtureControls: true,
  };
  const emptyModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: readySource,
    workState: readyWork.getState(),
    stageState: emptyState,
  });
  const emptyHtml = render(
    React.createElement(
      SessionStageView,
      {
        model: emptyModel,
        stageState: emptyState,
        onBack: () => undefined,
        onReconnect: () => undefined,
      },
      transcript(emptyState),
    ),
  );
  assert.ok(emptyHtml.includes(renderedStageCopy.emptyTitle));
  assert.ok(emptyHtml.includes(renderedStageCopy.emptyBody));
  assert.doesNotMatch(emptyHtml, /Session not found/);

  const revokedState = { ...emptyState, phase: 'revoked' as const };
  const revokedModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: {
      state: 'not-ready',
      reason: 'revoked',
      errorCode: 'revoked',
      previousIdentity: FIXTURE_GATEWAY_IDENTITY,
    },
    workState: readyWork.getState(),
    stageState: revokedState,
  });
  const revokedHtml = render(
    React.createElement(SessionStageView, {
      model: revokedModel,
      stageState: revokedState,
      onBack: () => undefined,
      onReconnect: () => undefined,
    }),
  );
  assert.ok(revokedHtml.includes(renderedStageCopy.revokedTitle));
  assert.equal(revokedHtml.includes(renderedStageCopy.emptyTitle), false);
  await offlineStage.dispose();
  await offlineWork.dispose();
  await readyWork.dispose();
});

test('real mode is read-only and hides fixture inspector controls', async () => {
  const fixture = await readyFixtureStates();
  const realModel = {
    ...fixture.model,
    fixtureControls: false,
  };
  const html = render(
    React.createElement(
      SessionStageView,
      {
        model: realModel,
        stageState: fixture.stageState,
        onBack: () => undefined,
        onReconnect: () => undefined,
        inspectorAction: React.createElement('button', null, 'Inspector'),
      },
      transcript(fixture.stageState),
    ),
  );
  assert.ok(html.includes(renderedStageCopy.readOnly));
  assert.doesNotMatch(html, /aria-label="Inspector"/);

  const route = fs.readFileSync(
    path.join(mobileRoot, 'app', 'session', '[sessionId].tsx'),
    'utf8',
  );
  assert.match(route, /stageCopy\.realModeUnavailable/);
  assert.doesNotMatch(route, /demoData|demoTranscripts/);
  assert.doesNotMatch(route, /fixtures\/inspectors/);
  await fixture.work.dispose();
});

test('long-session rendering stays bounded and exposes jump-to-latest behavior', async () => {
  const fixture = await readyFixtureStates();
  const longItems = Array.from({ length: 400 }, (_, index) => ({
    id: `long-${index}`,
    kind: 'message' as const,
    role: 'assistant' as const,
    authorLabel: 'Codex',
    timeLabel: 'now',
    blocks: [{ kind: 'text' as const, text: `Long transcript item ${index}` }],
  }));
  const longState = {
    ...fixture.stageState,
    items: longItems,
    olderPageToken: 'older-page',
    revision: 2,
  };
  const html = render(transcript(longState));
  assert.match(html, /Long transcript item 0/);
  assert.match(html, /Long transcript item 399/);
  assert.match(html, /data-initial-num="16"/);
  assert.match(html, /data-window="5"/);
  assert.ok(html.includes(renderedStageCopy.loadEarlier));

  const { shouldShowJumpToLatest } = await import(
    '../src/features/session/SessionTranscriptView'
  );
  assert.equal(shouldShowJumpToLatest(0, 1000, 400), true);
  assert.equal(shouldShowJumpToLatest(550, 1000, 400), false);
  const viewSource = fs.readFileSync(
    path.join(mobileRoot, 'src', 'features', 'session', 'SessionTranscriptView.tsx'),
    'utf8',
  );
  assert.match(viewSource, /scrollToEnd/);
  assert.match(viewSource, /testID="jump-to-latest"/);
  await fixture.work.dispose();
});

test('session stage route consumes the #447 GatewaySource and Work/Session controllers', () => {
  const route = fs.readFileSync(
    path.join(mobileRoot, 'app', 'session', '[sessionId].tsx'),
    'utf8',
  );
  assert.match(route, /useGatewaySource\(\)/);
  assert.match(route, /createMobileGatewaySource\(connectSource, scenarioId\)/);
  assert.match(route, /useSessionStageSource\(source, sessionId\)/);
  assert.match(route, /<SessionStageView/);
  assert.match(route, /<SessionTranscriptView/);
  assert.match(route, /<ComposerPanel/);
  assert.match(route, /fixtureControls \?/);
  assert.doesNotMatch(route, /useMobileGatewaySource/);
  assert.doesNotMatch(route, /from '\.\.\/\.\.\/src\/transport/);
  assert.doesNotMatch(route, /connectionController/);
  assert.equal(sessionStageCopyFor('en').realModeUnavailable.includes('Read-only'), true);
});

test('real-ready session route wires the real Composer and removes the read-only transcript pill', async () => {
  const fixture = await readyFixtureStates();
  const html = render(
    React.createElement(
      SessionStageView,
      {
        model: { ...fixture.model, fixtureControls: false },
        stageState: fixture.stageState,
        transcriptReadOnly: false,
        onBack: () => undefined,
        onReconnect: () => undefined,
      },
      transcript(fixture.stageState),
    ),
  );
  assert.equal(html.includes(renderedStageCopy.readOnly), false);
  const route = fs.readFileSync(
    path.join(mobileRoot, 'app', 'session', '[sessionId].tsx'),
    'utf8',
  );
  assert.match(route, /useRealComposer\(source, sessionId\)/);
  assert.match(route, /source\.composerTransport/);
  assert.match(route, /transcriptReadOnly=\{!composerAvailable\}/);
  assert.match(route, /<ComposerPanel/);
  await fixture.work.dispose();
});

test('work route consumes the #447 GatewaySource without fixture fallback or demoData', () => {
  const route = fs.readFileSync(
    path.join(mobileRoot, 'app', '(tabs)', 'index.tsx'),
    'utf8',
  );
  assert.match(route, /useGatewaySource\(\)/);
  assert.match(route, /createMobileGatewaySource\(connectSource, scenarioId\)/);
  assert.match(route, /useWorkController\(ready\?\.work \?\? null, identity\)/);
  assert.match(route, /buildWorkScreenModel\(source, workState\)/);
  assert.doesNotMatch(route, /useFixtureWork|demoData|demoTranscripts/);
  assert.doesNotMatch(route, /features\/connect\/gatewaySource/);
  assert.doesNotMatch(route, /transport\//);
});

test('Work and session features keep connection and transport internals out of their imports', () => {
  for (const directory of ['work', 'session']) {
    const root = path.join(mobileRoot, 'src', 'features', directory);
    for (const name of fs.readdirSync(root)) {
      if (!/\.(tsx?|jsx?)$/.test(name)) continue;
      const content = fs.readFileSync(path.join(root, name), 'utf8');
      assert.doesNotMatch(
        content,
        /from\s+['"][^'"]*(?:features\/connect|transport\/|\/connect\/)/,
        `${directory}/${name}`,
      );
    }
  }
});

test('mobile gateway source fails closed without a provider and uses an explicit provider', () => {
  function SourceProbe() {
    const source = useMobileGatewaySource();
    return React.createElement(
      'span',
      null,
      source.state === 'ready'
        ? `ready:${source.fixtureControls}`
        : `${source.state}:${source.reason}:${source.errorCode}`,
    );
  }
  const withoutProvider = render(React.createElement(SourceProbe));
  assert.ok(
    withoutProvider.includes(
      `${NO_PROVIDER_GATEWAY_SOURCE.state}:${NO_PROVIDER_GATEWAY_SOURCE.reason}:${NO_PROVIDER_GATEWAY_SOURCE.errorCode}`,
    ),
  );

  const fixtureSource = {
    state: 'ready' as const,
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway('ready'),
    session: createFixtureSessionGateway('ready'),
    fixtureControls: true,
  };
  const withProvider = render(
    React.createElement(
      SessionGatewaySourceProvider,
      { source: fixtureSource },
      React.createElement(SourceProbe),
    ),
  );
  assert.match(withProvider, /ready:true/);
});
