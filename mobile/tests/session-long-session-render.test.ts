import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { registerHooks } from 'node:module';
import { sessionStageCopyFor } from '../src/features/session/sessionCopy';
import { createInitialSessionState } from '../src/features/session/sessionState';
import type {
  SessionStageState,
  SessionTranscriptItem,
} from '../src/features/session/types';
import { FIXTURE_GATEWAY_IDENTITY } from '../src/features/work/gatewayIdentity';
import { detectLocale } from '../src/i18n/copy';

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
      return nextResolve('react-native-web', context);
    }
    if (specifier === 'react-native-safe-area-context') {
      return { url: 'sovrel-long-render:safe-area', shortCircuit: true };
    }
    if (specifier === 'lucide-react-native') {
      return { url: 'sovrel-long-render:lucide', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'sovrel-long-render:safe-area') {
      return { format: 'module', source: SAFE_AREA_SHIM, shortCircuit: true };
    }
    if (url === 'sovrel-long-render:lucide') {
      return { format: 'module', source: LUCIDE_SHIM, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

let React: typeof import('react');
let renderToStaticMarkup: typeof import('react-dom/server')['renderToStaticMarkup'];
let AppShellProvider: typeof import('../src/state/AppShellContext')['AppShellProvider'];
let SessionTranscriptView: typeof import('../src/features/session/SessionTranscriptView')['SessionTranscriptView'];

before(async () => {
  React = await import('react');
  ({ renderToStaticMarkup } = await import('react-dom/server'));
  ({ AppShellProvider } = await import('../src/state/AppShellContext'));
  ({ SessionTranscriptView } = await import(
    '../src/features/session/SessionTranscriptView'
  ));
});

test('real react-native-web FlatList keeps a 400-item transcript render bounded', () => {
  const items: SessionTranscriptItem[] = Array.from({ length: 400 }, (_, index) => ({
    id: `long-${index}`,
    kind: 'message',
    role: 'assistant',
    authorLabel: 'Codex',
    timeLabel: 'now',
    blocks: [{ kind: 'text', text: `Long transcript item ${index}` }],
  }));
  const state: SessionStageState = {
    ...createInitialSessionState(FIXTURE_GATEWAY_IDENTITY, 'session-long'),
    phase: 'ready',
    items,
    cursor: {
      streamId: 'session.transcript:session-long',
      epoch: 'epoch-1',
      seq: 1,
    },
    olderPageToken: 'older-page',
    revision: 1,
  };
  const html = renderToStaticMarkup(
    React.createElement(
      AppShellProvider,
      null,
      React.createElement(SessionTranscriptView, {
        state,
        onLoadOlder: () => undefined,
        onRetry: () => undefined,
        keyboardShouldPersistTaps: 'handled',
        keyboardDismissMode: 'on-drag',
      }),
    ),
  );
  const renderedItems: string[] = html.match(/Long transcript item \d+/g) ?? [];
  const copy = sessionStageCopyFor(detectLocale());
  assert.ok(renderedItems.length > 0, 'virtualized list should render an initial window');
  assert.ok(renderedItems.length <= 32, `rendered ${renderedItems.length} items`);
  assert.equal(renderedItems.includes('Long transcript item 0'), true);
  assert.equal(renderedItems.includes('Long transcript item 399'), false);
  assert.equal(html.includes(copy.loadEarlier), true);
});
