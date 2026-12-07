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
  buildFileContextMenuItems,
  clampContextMenuPosition,
  findNextEnabledIndex,
  isImageFilePath,
  isPasswordInput,
  isTextEditableElement,
  normalizeContextMenuItems,
  shouldBypassDesktopContextMenu,
  type ContextMenuItem,
  type FileContextActionDetail,
} from '../src/lib/contextMenu';

Object.assign(globalThis, { React });

const { ContextMenu, extractFileContextTarget } = await import('../src/components/ContextMenu');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

test('shouldBypassDesktopContextMenu only allows Ctrl+Shift+RightClick developer escape', () => {
  assert.equal(shouldBypassDesktopContextMenu({ ctrlKey: false, shiftKey: false }), false);
  assert.equal(shouldBypassDesktopContextMenu({ ctrlKey: true, shiftKey: false }), false);
  assert.equal(shouldBypassDesktopContextMenu({ ctrlKey: false, shiftKey: true }), false);
  assert.equal(shouldBypassDesktopContextMenu({ ctrlKey: true, shiftKey: true }), true);
});

test('clampContextMenuPosition prevents viewport overflow on right and bottom edges', () => {
  assert.deepEqual(
    clampContextMenuPosition({
      x: 100,
      y: 120,
      menuWidth: 200,
      menuHeight: 160,
      viewportWidth: 1280,
      viewportHeight: 720,
    }),
    { left: 100, top: 120 },
  );

  // Near bottom-right corner: flips left & up inside 8px margin.
  assert.deepEqual(
    clampContextMenuPosition({
      x: 1260,
      y: 700,
      menuWidth: 200,
      menuHeight: 160,
      viewportWidth: 1280,
      viewportHeight: 720,
    }),
    { left: 1060, top: 540 },
  );

  // Tiny viewport clamps safely to margin floor.
  assert.deepEqual(
    clampContextMenuPosition({
      x: 2,
      y: 2,
      menuWidth: 240,
      menuHeight: 200,
      viewportWidth: 200,
      viewportHeight: 150,
    }),
    { left: 8, top: 8 },
  );
});

test('findNextEnabledIndex skips separators and disabled items and wraps around', () => {
  const items: ContextMenuItem[] = [
    { id: 'a', label: 'A', disabled: true, onSelect: () => {} },
    { id: 'b', label: 'B', onSelect: () => {} },
    { kind: 'separator', id: 'sep' },
    { id: 'c', label: 'C', onSelect: () => {} },
    { id: 'd', label: 'D', disabled: true, onSelect: () => {} },
  ];

  assert.equal(findNextEnabledIndex(items, -1, 'first'), 1);
  assert.equal(findNextEnabledIndex(items, -1, 'last'), 3);
  assert.equal(findNextEnabledIndex(items, 1, 1), 3);
  assert.equal(findNextEnabledIndex(items, 3, 1), 1);
  assert.equal(findNextEnabledIndex(items, 1, -1), 3);
  assert.equal(findNextEnabledIndex(items, 3, -1), 1);

  assert.equal(
    findNextEnabledIndex(
      [{ kind: 'separator', id: 's' }, { id: 'x', label: 'X', disabled: true, onSelect: () => {} }],
      -1,
      'first',
    ),
    -1,
  );
});

test('normalizeContextMenuItems strips leading, trailing, and duplicate separators', () => {
  const normalized = normalizeContextMenuItems([
    { kind: 'separator', id: 's0' },
    { id: 'copy', label: 'Copy', onSelect: () => {} },
    { kind: 'separator', id: 's1' },
    { kind: 'separator', id: 's2' },
    { id: 'paste', label: 'Paste', onSelect: () => {} },
    { kind: 'separator', id: 's3' },
  ]);
  assert.deepEqual(
    normalized.map((item) => item.id),
    ['copy', 's1', 'paste'],
  );
});

test('isTextEditableElement and isPasswordInput classify DOM targets accurately', () => {
  assert.equal(
    isTextEditableElement({ nodeType: 1, tagName: 'INPUT', type: 'text' } as unknown as EventTarget),
    true,
  );
  assert.equal(
    isTextEditableElement({ nodeType: 1, tagName: 'TEXTAREA' } as unknown as EventTarget),
    true,
  );
  assert.equal(
    isTextEditableElement({ nodeType: 1, tagName: 'DIV', isContentEditable: true } as unknown as EventTarget),
    true,
  );
  assert.equal(
    isTextEditableElement({ nodeType: 1, tagName: 'INPUT', type: 'checkbox' } as unknown as EventTarget),
    false,
  );
  assert.equal(
    isTextEditableElement({ nodeType: 1, tagName: 'BUTTON' } as unknown as EventTarget),
    false,
  );
  assert.equal(
    isPasswordInput({ tagName: 'INPUT', type: 'password' } as unknown as EventTarget),
    true,
  );
  assert.equal(
    isPasswordInput({ tagName: 'INPUT', type: 'text' } as unknown as EventTarget),
    false,
  );
});

test('<ContextMenu /> renders ARIA menu items, shortcuts, separators, and disabled state', () => {
  setLocale('zh-CN');
  const closed = renderToStaticMarkup(
    createElement(ContextMenu, {
      open: false,
      x: 10,
      y: 10,
      items: [{ id: 'copy', label: '复制', onSelect: () => {} }],
      onClose: () => {},
    }),
  );
  assert.equal(closed, '');

  const markup = renderToStaticMarkup(
    createElement(ContextMenu, {
      open: true,
      x: 40,
      y: 60,
      items: [
        { id: 'copy', label: '复制', shortcut: 'Ctrl+C', icon: 'copy', onSelect: () => {} },
        { id: 'cut', label: '剪切', shortcut: 'Ctrl+X', icon: 'scissors', disabled: true, onSelect: () => {} },
        { kind: 'separator', id: 'sep-1' },
        { id: 'close', label: '关闭标签', icon: 'x', danger: true, onSelect: () => {} },
      ],
      onClose: () => {},
    }),
  );
  assert.match(markup, /role="menu"/);
  assert.match(markup, /aria-label="上下文菜单"/);
  assert.match(markup, /data-context-action="copy"/);
  assert.match(markup, /Ctrl\+C/);
  assert.match(markup, /disabled=""[^>]*aria-disabled="true"[^>]*data-context-action="cut"/);
  assert.match(markup, /role="separator"/);
  assert.match(markup, /desktop-context-menu__item--danger/);
});

test('32-context-menu.css and 15-services.css use zero literal colors', () => {
  for (const file of ['32-context-menu.css', '15-services.css', '56-media-tabs.css']) {
    const css = fs.readFileSync(
      path.join(repoRoot, 'web', 'src', 'styles', 'components', file),
      'utf8',
    );
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${file} must not use hex literals`);
    assert.doesNotMatch(css, /\brgba?\s*\(/i, `${file} must not use rgb/rgba literals`);
    assert.doesNotMatch(css, /\bhsla?\s*\(/i, `${file} must not use hsl/hsla literals`);
  }
});

test('buildFileContextMenuItems builds complete image and non-image menus for data-local-path targets', () => {
  assert.equal(isImageFilePath('C:\\proj\\dual_cam_rgbd_compare.png'), true);
  assert.equal(isImageFilePath('C:\\proj\\dual_compare_report.json'), false);

  const dispatched: FileContextActionDetail[] = [];
  const labels = {
    preview: '在右侧栏预览',
    openDefault: '使用默认应用打开',
    revealInFolder: '在文件夹中打开并选中',
    copyPath: '复制路径',
    copyImage: '复制图片',
    downloadFile: '下载文件',
  };

  const imageItems = buildFileContextMenuItems(
    {
      path: 'C:\\proj\\dual_cam_rgbd_compare.png',
      mediaUrl: null,
      mediaToken: null,
      mediaKind: null,
      name: 'dual_cam_rgbd_compare.png',
      hostId: 'host-local',
      cwd: 'C:\\proj',
      workspaceId: 'ws-1',
    },
    labels,
    (detail) => dispatched.push(detail),
  );
  assert.deepEqual(
    imageItems.map((item) => item.id),
    [
      'file-preview',
      'file-open-default',
      'file-reveal',
      'file-sep-1',
      'file-copy-path',
      'file-copy-image',
      'file-download',
    ],
  );
  for (const item of imageItems) {
    if (item.kind !== 'separator') item.onSelect();
  }
  assert.deepEqual(
    dispatched.map((entry) => entry.action),
    ['preview', 'open-default', 'reveal', 'copy-path', 'copy-image', 'download'],
  );
  assert.equal(dispatched[0]?.cwd, 'C:\\proj');
  assert.equal(dispatched[0]?.hostId, 'host-local');
  assert.equal(dispatched[0]?.workspaceId, 'ws-1');

  const jsonItems = buildFileContextMenuItems(
    {
      path: 'C:\\proj\\dual_compare_report.json',
      mediaUrl: null,
      mediaToken: null,
      mediaKind: null,
      name: 'dual_compare_report.json',
      hostId: 'host-local',
      cwd: 'C:\\proj',
      workspaceId: null,
    },
    labels,
    () => {},
  );
  assert.deepEqual(
    jsonItems.map((item) => item.id),
    [
      'file-preview',
      'file-open-default',
      'file-reveal',
      'file-sep-1',
      'file-copy-path',
      'file-download',
    ],
  );
});

test('extractFileContextTarget reads data-local-path and nearest host/cwd/workspace context', () => {
  const hostNode = {
    getAttribute(attr: string) {
      if (attr === 'data-host-id') return 'host-1';
      if (attr === 'data-session-cwd') return 'C:\\Projects\\demo';
      if (attr === 'data-workspace-id') return 'ws-demo';
      return null;
    },
  };
  const pillNode = {
    getAttribute(attr: string) {
      if (attr === 'data-local-path') return 'C:\\Projects\\demo\\dual_cam_rgbd_compare.png';
      if (attr === 'title') return 'C:\\Projects\\demo\\dual_cam_rgbd_compare.png';
      return null;
    },
    closest(selector: string) {
      if (selector.includes('data-local-path')) return pillNode;
      if (selector === '[data-host-id]') return hostNode;
      if (selector === '[data-session-cwd]') return hostNode;
      if (selector === '[data-workspace-id]') return hostNode;
      return null;
    },
  };
  const labelSpan = {
    getAttribute: () => null,
    closest(selector: string) {
      if (selector.includes('data-local-path')) return pillNode;
      return null;
    },
  };

  const target = extractFileContextTarget(labelSpan as unknown as Element);
  assert.deepEqual(target, {
    path: 'C:\\Projects\\demo\\dual_cam_rgbd_compare.png',
    mediaUrl: null,
    mediaToken: null,
    mediaKind: null,
    name: 'C:\\Projects\\demo\\dual_cam_rgbd_compare.png',
    hostId: 'host-1',
    cwd: 'C:\\Projects\\demo',
    workspaceId: 'ws-demo',
  });
});
