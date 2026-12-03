import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

const {
  archiveToggleBlockedReason,
  readAcpConfigOptions,
  readApprovalEvent,
  readPendingRequest,
} = await import('../src/views/console/sessionEvents');
const { useSessionActions } = await import('../src/views/console/useSessionActions');
const { useWorkbenchPanels } = await import('../src/views/console/useWorkbenchPanels');
const { SessionActionsMenu } = await import('../src/views/console/SessionActionsMenu');
const { ClaudeComposerNotice } = await import('../src/views/console/ClaudeComposerNotice');
const { setLocale, translate } = await import('../src/i18n/store');

setLocale('en-US');

function SessionActionsProbe() {
  const actions = useSessionActions({
    hostId: null,
    sessionId: null,
    onApprovalResolved: () => {},
    onConfigOptions: () => {},
    onError: () => {},
  });
  return createElement(
    'span',
    null,
    `approval=${actions.approvalBusyId};config=${actions.acpConfigBusy}`,
  );
}

function WorkbenchPanelsProbe() {
  const panels = useWorkbenchPanels();
  return createElement(
    'span',
    null,
    `open=${panels.artifactOpen};mode=${panels.panelMode};` +
      `rail=${panels.railWidth};artifact=${panels.artifactWidth}`,
  );
}

test('session event parsers keep the stream contract in one module', () => {
  assert.deepEqual(readApprovalEvent({ approvalId: 'a1', kind: 'command' }), {
    approvalId: 'a1',
    kind: 'command',
    params: undefined,
  });
  assert.equal(readApprovalEvent({ kind: 'command' }), null);
  assert.equal(
    readPendingRequest({ id: 7, method: 'session/request_permission' })?.approvalId,
    '7',
  );
  assert.equal(readPendingRequest({ id: 7, method: 'ignored' }), null);
  assert.deepEqual(
    readAcpConfigOptions({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'fast',
          options: [{ value: 'fast', name: 'Fast' }],
        },
      ],
    })?.map((option) => option.id),
    ['model'],
  );
  assert.equal(
    archiveToggleBlockedReason({ id: 's', archived: false } as never, true),
    null,
  );
});

test('session action hook starts idle', () => {
  assert.equal(
    renderToStaticMarkup(createElement(SessionActionsProbe)),
    '<span>approval=null;config=false</span>',
  );
});

test('workbench panel hook starts closed with stable pane sizes', () => {
  assert.equal(
    renderToStaticMarkup(createElement(WorkbenchPanelsProbe)),
    '<span>open=false;mode=changes;rail=272;artifact=312</span>',
  );
});

test('lazy session menu keeps its compact panel contract', () => {
  const markup = renderToStaticMarkup(
    createElement(SessionActionsMenu, {
      provider: 'codex',
      selectedClaude: false,
      forkId: 'fork-1',
      showActivity: false,
      onForkDetails: () => {},
      onForkConversation: () => {},
      onOpenServices: () => {},
      onToggleActivity: () => {},
    }),
  );
  assert.match(markup, /session-actions__menu/);
  assert.match(markup, /Fork details/);
  assert.match(markup, /Web services/);
});

test('Claude notice renders a readable fallback and retryable action', () => {
  const fallback = renderToStaticMarkup(
    createElement(ClaudeComposerNotice, {
      readiness: null,
      workspaceBusy: false,
      workspaceError: '',
      sessionLoading: true,
      onOpenTerminal: () => {},
      onOpenHostSettings: () => {},
      onPrepareWorkspace: () => {},
    }),
  );
  assert.match(fallback, /Checking Claude terminal capability/);

  const blocked = renderToStaticMarkup(
    createElement(ClaudeComposerNotice, {
      readiness: {
        mode: 'needs_binary',
        action: null,
        headline: 'Claude CLI unavailable',
        detail: 'Set the CLI path.',
        cwd: null,
        workspace: null,
      },
      workspaceBusy: false,
      workspaceError: '',
      sessionLoading: false,
      onOpenTerminal: () => {},
      onOpenHostSettings: () => {},
      onPrepareWorkspace: () => {},
    }),
  );
  assert.match(blocked, /Set Claude CLI path/);
});

test('dialog copy is registered when its lazy feature module loads', async () => {
  assert.match(translate('en-US', 'dialog.tasks.title'), /⟦dialog\.tasks\.title⟧/);
  await import('../src/i18n/dialogCatalogs');
  assert.equal(translate('en-US', 'dialog.tasks.title'), 'Task center');
  assert.equal(translate('zh-CN', 'dialog.tasks.title'), '任务中心');
});
