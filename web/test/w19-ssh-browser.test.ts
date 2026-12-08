import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { api } from '../src/lib/api';
import { summarizeSessionIndexWarnings } from '../src/lib/sessionIndexWarnings';
import { AddWorkspaceForm } from '../src/views/settings/projects/AddWorkspaceForm';

test('#202 AddWorkspaceForm exposes remote/local folder browser trigger & api.listHostFiles works', () => {
  assert.equal(typeof api.listHostFiles, 'function');
  const html = renderToStaticMarkup(
    createElement(AddWorkspaceForm, {
      newWorkspace: {
        projectId: '',
        hostId: 'h-zgca',
        cwd: '',
        branch: '',
        kind: 'checkout',
        parentWorkspaceId: '',
      },
      projects: [],
      hosts: [
        {
          id: 'h-zgca',
          name: 'zgca',
          kind: 'ssh',
          sshTarget: 'root@115.190.90.101',
          sshPort: 26308,
          enabled: true,
          status: 'online',
          lastSeenAt: null,
          error: null,
          errorKind: null,
          cliStatus: 'ready',
          serverVersion: null,
          codexHome: null,
        },
      ],
      workspaces: [],
      busy: false,
      onChange: () => {},
      onCreate: () => {},
    }),
  );
  assert.match(html, /data-testid="workspace-browse-folder-btn"/);
});

test('#202 summarizeSessionIndexWarnings suppresses cli-missing and not-configured while surfacing timeouts', () => {
  const hosts = [{ id: 'h-zgca', name: 'zgca', status: 'online', cliStatus: 'ready', hostReachable: true }];
  const quiet = summarizeSessionIndexWarnings(
    [
      { hostId: 'h-zgca', provider: 'claude-code', kind: 'cli-missing', message: 'missing' },
      { hostId: 'h-zgca', provider: 'agy', kind: 'not-configured', message: 'not configured' },
    ],
    hosts,
  );
  assert.equal(quiet, null);

  const realErr = summarizeSessionIndexWarnings(
    [{ hostId: 'h-zgca', provider: 'codex', kind: 'timeout', message: 'Session discovery timed out.' }],
    hosts,
  );
  assert.ok(realErr);
  assert.deepEqual(realErr.hosts, ['zgca']);
});

test('#202 63-w19-ssh-browser.css keeps zero literal colors and zero static color transitions', () => {
  const cssPath = path.resolve(import.meta.dirname, '..', 'src', 'styles', 'components', '63-w19-ssh-browser.css');
  const raw = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(raw.match(/#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/g), null);
  assert.equal(raw.match(/transition\s*:[^;]*(?:\ball\b|\bcolor\b|background-color|border-color)/g), null);
});
