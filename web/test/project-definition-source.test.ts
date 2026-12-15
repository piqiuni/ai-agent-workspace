import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  api,
  configureHubClient,
  createHubClient,
  type ProjectDefinitionSelection,
} from '../src/lib/api';
import { setLocale } from '../src/i18n/store';
import { ProjectDefinitionSourcePanel } from '../src/views/plan/ProjectDefinitionSourcePanel';

Object.assign(globalThis, { React });
setLocale('en-US');

function selection(
  candidates: ProjectDefinitionSelection['candidates'],
): ProjectDefinitionSelection {
  return {
    revision: 'project-definition-selection-v1',
    projectId: 'project',
    hubProjectId: 'project',
    bindingWorkspaceId: null,
    candidates,
    selected: null,
    requiresWorkspaceSelection: true,
    archive: {
      projectId: 'project',
      state: 'active',
      archivedAt: null,
      reason: null,
    },
  };
}

test('definition source selection renders zero, single and unavailable candidates', () => {
  const empty = renderToStaticMarkup(
    React.createElement(ProjectDefinitionSourcePanel, {
      projectId: 'project',
      projectName: 'Project',
      selection: selection([]),
      onConfirmed: () => {},
    }),
  );
  assert.match(empty, /No Workspace candidate is available/);
  assert.match(empty, /project-definition-confirm/);

  const unavailable = renderToStaticMarkup(
    React.createElement(ProjectDefinitionSourcePanel, {
      projectId: 'project',
      projectName: 'Project',
      selection: selection([
        {
          workspaceId: 'workspace',
          hostId: 'remote',
          kind: 'worktree',
          branch: null,
          label: '/project',
          source: 'unknown',
          available: false,
          freshness: 'unknown',
          sampledAt: null,
          hasProjectYaml: false,
          hasLegacyPmJson: false,
          conflictCodes: [],
          diagnostics: [],
        },
      ]),
      onConfirmed: () => {},
    }),
  );
  assert.match(unavailable, /data-definition-workspace="workspace"/);
  assert.match(unavailable, /Unavailable/);
});

test('definition source API keeps preview and confirmation explicit', async () => {
  const calls: { url: string; body: unknown }[] = [];
  configureHubClient(createHubClient({
    fetcher: async (input, init) => {
      calls.push({
        url: String(input),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  }));
  await api.projectDefinitionSelection('project/a');
  await api.previewProjectDefinitionSource('project/a', 'workspace/a', 'preview-op');
  await api.confirmProjectDefinitionSource(
    'project/a',
    'workspace/a',
    'digest',
    'confirm-op',
  );
  assert.equal(calls[0]?.url, '/api/projects/project%2Fa/pm/definition');
  assert.equal(calls[1]?.url, '/api/projects/project%2Fa/pm/definition/source/preview');
  assert.deepEqual(calls[1]?.body, { workspaceId: 'workspace/a', operationId: 'preview-op' });
  assert.equal(calls[2]?.url, '/api/projects/project%2Fa/pm/definition/source/confirm');
  assert.deepEqual(calls[2]?.body, {
    workspaceId: 'workspace/a',
    previewDigest: 'digest',
    operationId: 'confirm-op',
  });
});
