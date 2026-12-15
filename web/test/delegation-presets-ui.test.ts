import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { setLocale } from '../src/i18n/store';
import { DelegationPresetEditor } from '../src/views/orchestrate/DelegationPresetEditor';
import { DelegationPresetPanel } from '../src/views/orchestrate/DelegationPresetPanel';
import type { DelegationPreset } from '../src/lib/delegationPresets/model';

const preset: DelegationPreset = {
  id: 'preset-00000000-0000-4000-8000-000000000001',
  title: 'Release verification',
  revision: 1,
  createdAt: 1,
  updatedAt: 2,
  steps: [
    {
      stepId: 'step-1',
      target: { hostId: 'host-1', workspaceId: 'workspace-1', providerId: 'codex' },
      taskText: 'Plan the change',
      permission: 'readonly',
      dependsOnStepIds: [],
    },
    {
      stepId: 'step-2',
      target: { hostId: 'host-2', workspaceId: 'workspace-2', providerId: 'claude-code' },
      taskText: 'Verify the change\n@file',
      permission: 'readonly',
      dependsOnStepIds: ['step-1'],
    },
  ],
};

test('personal preset panel and editor render local draft-only controls', () => {
  setLocale('en-US');
  const panel = renderToStaticMarkup(
    React.createElement(DelegationPresetPanel, {
      userId: null,
      hosts: [],
      onOpenDelegationReview: () => {},
    }),
  );
  assert.match(panel, /data-testid="delegation-presets"/);
  assert.match(panel, /My orchestration presets/);
  assert.match(panel, /No personal delegation presets yet/);
  assert.match(panel, /New preset/);

  const editor = renderToStaticMarkup(
    React.createElement(DelegationPresetEditor, {
      userId: 'user-a',
      hosts: [],
      mode: 'edit',
      preset,
      onClose: () => {},
      onSaved: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(editor, /Edit orchestration preset/);
  assert.match(editor, /Local preset/);
  assert.match(editor, /Release verification/);
  assert.match(editor, /step-1/);
  assert.match(editor, /step-2/);
  assert.match(editor, /Verified Workspace/);
  assert.match(editor, /Dependencies/);
  assert.match(editor, /Add step/);
  assert.match(editor, /Preview|plans|review/i);

  const preview = renderToStaticMarkup(
    React.createElement(DelegationPresetEditor, {
      userId: 'user-a',
      hosts: [],
      mode: 'preview',
      preset,
      onClose: () => {},
      onSaved: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(preview, /Preview only/);
  assert.match(preview, /No plans or review have been written yet/);
  assert.match(preview, /Create plans &amp; review/);
  assert.match(preview, /No Provider runs/);
  assert.match(preview, /Plan the change/);
  assert.match(preview, /Depends on: step-1/);
});
