import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  formatPreviewText,
  mediaTabIdOf,
  removeMediaTab,
  removeOtherMediaTabs,
  upsertMediaTab,
} from '../src/lib/mediaTabs';
import type { MediaRef } from '../src/lib/api';
import {
  normalizeLocalFileInput,
  useConsoleFileOpener,
  workspaceIdForSession,
} from '../src/views/console/useConsoleFileOpener';
import { TranscriptStore } from '../src/lib/transcriptStore';

Object.assign(globalThis, { React });

const { RightFileTabsPane } = await import('../src/components/RightFileTabsPane');
const { ArtifactPanel } = await import('../src/components/ArtifactPanel');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

test('mediaTabs helpers manage multi-tab insert, deduplication, close, and close-others', () => {
  const imgA: MediaRef = {
    kind: 'image',
    url: '/api/hosts/h1/media?media=tok-a',
    media: 'tok-a',
    path: 'C:\\repo\\dual_cam_rgbd_compare.png',
    name: 'dual_cam_rgbd_compare.png',
    bytes: 4096,
  };
  const jsonB: MediaRef = {
    kind: 'file',
    url: '/api/hosts/h1/media?media=tok-b',
    media: 'tok-b',
    path: 'C:\\repo\\dual_compare_report.json',
    name: 'dual_compare_report.json',
    bytes: 512,
  };
  const imgC: MediaRef = {
    kind: 'image',
    url: '/api/hosts/h1/media?media=tok-c',
    media: 'tok-c',
    path: 'C:\\repo\\depth_map.png',
    name: 'depth_map.png',
  };

  let state = upsertMediaTab([], imgA);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, 'token:tok-a');

  state = upsertMediaTab(state.tabs, jsonB);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, 'token:tok-b');

  // Re-opening imgA focuses existing tab instead of duplicating or wiping jsonB
  state = upsertMediaTab(state.tabs, { ...imgA, bytes: 8192 });
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, 'token:tok-a');
  assert.equal(state.tabs[0]?.bytes, 8192);

  state = upsertMediaTab(state.tabs, imgC);
  assert.equal(state.tabs.length, 3);
  assert.equal(state.activeTabId, 'token:tok-c');

  // Closing active tab promotes adjacent tab
  const afterClose = removeMediaTab(state.tabs, state.activeTabId, 'token:tok-c');
  assert.equal(afterClose.tabs.length, 2);
  assert.equal(afterClose.activeTabId, 'token:tok-b');

  // Close others keeps only the target tab
  const afterCloseOthers = removeOtherMediaTabs(state.tabs, mediaTabIdOf(jsonB));
  assert.equal(afterCloseOthers.tabs.length, 1);
  assert.equal(afterCloseOthers.activeTabId, 'token:tok-b');
});

test('formatPreviewText pretty-prints valid JSON and falls back cleanly for invalid JSON', () => {
  const formatted = formatPreviewText('{"a":1,"nested":{"ok":true}}', 'json');
  assert.equal(formatted.formattedJson, true);
  assert.equal(formatted.lines.length, 6);
  assert.match(formatted.text, /\n  "a": 1,/);

  const partial = formatPreviewText('{"a": ', 'json');
  assert.equal(partial.formattedJson, false);
  assert.equal(partial.text, '{"a": ');
});

test('normalizeLocalFileInput handles sandbox:, file:/// Windows paths, and line suffixes', () => {
  assert.equal(
    normalizeLocalFileInput('sandbox:///C:/Projects/demo/dual_cam_rgbd_compare.png#L12'),
    'C:/Projects/demo/dual_cam_rgbd_compare.png',
  );
  assert.equal(
    normalizeLocalFileInput('file:///C:/Projects/demo/dual_compare_report.json:45:2'),
    'C:/Projects/demo/dual_compare_report.json',
  );
  assert.equal(normalizeLocalFileInput('dual_cam_rgbd_compare.png'), 'dual_cam_rgbd_compare.png');
  assert.equal(
    workspaceIdForSession('h1', 'C:\\Projects\\demo\\sub', [
      { id: 'w1', hostId: 'h1', cwd: 'C:/Projects/demo', projectId: null, branch: null, kind: 'checkout', parentWorkspaceId: null },
    ]),
    'w1',
  );
});

test('useConsoleFileOpener does not block when workspaces cache has no match and sends cwd', () => {
  const source = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'views', 'console', 'useConsoleFileOpener.ts'),
    'utf8',
  );
  assert.doesNotMatch(source, /openFileOutside/);
  assert.match(source, /api\s*\.\s*mountMedia\(selectedHostId,\s*path,\s*effectiveCwd,\s*workspaceId\)/);
  // Ensure unused import check isn't triggered; reference hook symbolically
  assert.equal(typeof useConsoleFileOpener, 'function');
});

test('<RightFileTabsPane /> and <ArtifactPanel /> render multi-tab strip, image controls, and action bar', () => {
  setLocale('zh-CN');
  const tabs: MediaRef[] = [
    {
      kind: 'image',
      url: '/api/hosts/h1/media?media=tok-img',
      media: 'tok-img',
      path: 'C:\\proj\\dual_cam_rgbd_compare.png',
      name: 'dual_cam_rgbd_compare.png',
      bytes: 2048,
    },
    {
      kind: 'file',
      url: '/api/hosts/h1/media?media=tok-json',
      media: 'tok-json',
      path: 'C:\\proj\\dual_compare_report.json',
      name: 'dual_compare_report.json',
      bytes: 256,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(RightFileTabsPane, {
      tabs,
      activeTabId: 'token:tok-img',
      hostId: 'h1',
      hostKind: 'local',
      sessionCwd: 'C:\\proj',
      openError: 'File missing',
      onSelectTab: () => {},
      onCloseTab: () => {},
      onCloseOtherTabs: () => {},
      onRevealFile: () => {},
      onOpenDefault: () => {},
      onCopyPath: () => {},
      onDownloadFile: () => {},
    }),
  );

  assert.match(html, /data-testid="right-file-tabs-pane"/);
  assert.match(html, /dual_cam_rgbd_compare\.png/);
  assert.match(html, /dual_compare_report\.json/);
  assert.match(html, /class="media-tabs-close-others"[^>]*aria-label="关闭其他标签"/);
  assert.match(html, /适应窗口/);
  assert.match(html, /100%/);
  assert.match(html, /在文件夹中显示/);
  assert.match(html, /默认应用打开/);
  assert.match(html, /复制路径/);
  assert.match(html, /下载/);
  assert.match(html, /File missing/);

  const artifactHtml = renderToStaticMarkup(
    createElement(ArtifactPanel, {
      session: null,
      structure: [],
      store: new TranscriptStore(),
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      onClose: () => {},
      hostId: 'h1',
      hostKind: 'local',
      preview: tabs[0]!,
      openMediaTabs: tabs,
      activeMediaTabId: 'token:tok-img',
      onClearPreview: () => {},
      onOpenMedia: () => {},
    }),
  );
  assert.match(artifactHtml, /data-testid="right-file-tabs-pane"/);
});

test('56-media-tabs.css uses zero literal colors and zero static color transitions', () => {
  const css = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'styles', 'components', '56-media-tabs.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '56-media-tabs.css must not use hex literals');
  assert.doesNotMatch(css, /\brgba?\s*\(/i, '56-media-tabs.css must not use rgb/rgba literals');
  assert.doesNotMatch(css, /\bhsla?\s*\(/i, '56-media-tabs.css must not use hsl/hsla literals');
  assert.doesNotMatch(
    css,
    /transition\s*:[^;]*(?:color|background|border-color)/i,
    '56-media-tabs.css must not define static color transitions',
  );
  assert.match(css, /\.media-tabs-strip\s*\{[^}]*overflow-x:\s*auto;[^}]*scroll-behavior:\s*smooth;/s);
  assert.match(css, /\.media-tab\s*\{[^}]*min-width:\s*112px;[^}]*max-width:\s*190px;/s);
});
