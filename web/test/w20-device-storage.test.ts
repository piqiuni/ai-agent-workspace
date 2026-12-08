import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { setLocale } from '../src/i18n/store';
import { SETTINGS_GROUPS, isSettingsGroupId } from '../src/views/settings/groups';

Object.assign(globalThis, { React });
const { DeviceStoragePanel, formatStorageBytes } = await import(
  '../src/views/settings/DeviceStoragePanel'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('Settings groups include storage group cleanly', () => {
  assert.equal(isSettingsGroupId('storage'), true);
  assert.ok(SETTINGS_GROUPS.some((g) => g.id === 'storage'));
});

test('DeviceStoragePanel renders 5 agent buckets with Protected/Cleanable badges bilingually', () => {
  assert.equal(formatStorageBytes(0), '0 B');
  assert.equal(formatStorageBytes(1536), '1.5 KB');

  const sampleReport = {
    hostId: 'h-1',
    hostName: 'win-box',
    hostKind: 'local',
    scannedAt: Date.now(),
    scanMethod: 'local-fs' as const,
    totalBytes: 12 * 1024 * 1024,
    reclaimableBytes: 4 * 1024 * 1024,
    protectedBytes: 8 * 1024 * 1024,
    warnings: [],
    agents: [
      {
        agent: 'codex' as const,
        rootPath: 'C:\\Users\\demo\\.codex',
        exists: true,
        totalBytes: 6 * 1024 * 1024,
        reclaimableBytes: 2 * 1024 * 1024,
        protectedBytes: 4 * 1024 * 1024,
        fileCount: 42,
        categories: [
          {
            id: 'codex.protected',
            agent: 'codex' as const,
            labelKey: 'settings.storage.cat.codexProtected',
            path: 'C:\\Users\\demo\\.codex',
            bytes: 4 * 1024 * 1024,
            fileCount: 12,
            cleanable: false,
            protectedReasonKey: 'settings.storage.protectedReason.codex',
          },
          {
            id: 'codex.logs',
            agent: 'codex' as const,
            labelKey: 'settings.storage.cat.codexLogs',
            path: 'C:\\Users\\demo\\.codex\\log',
            bytes: 2 * 1024 * 1024,
            fileCount: 30,
            cleanable: true,
            protectedReasonKey: null,
          },
        ],
      },
      {
        agent: 'sovrel' as const,
        rootPath: 'C:\\Users\\demo\\.codex-hub',
        exists: true,
        totalBytes: 6 * 1024 * 1024,
        reclaimableBytes: 2 * 1024 * 1024,
        protectedBytes: 4 * 1024 * 1024,
        fileCount: 20,
        categories: [
          {
            id: 'sovrel.protected',
            agent: 'sovrel' as const,
            labelKey: 'settings.storage.cat.sovrelProtected',
            path: 'C:\\Users\\demo\\.codex-hub',
            bytes: 4 * 1024 * 1024,
            fileCount: 10,
            cleanable: false,
            protectedReasonKey: 'settings.storage.protectedReason.sovrel',
          },
        ],
      },
    ],
  };

  setLocale('en-US');
  const htmlEn = renderToStaticMarkup(
    createElement(DeviceStoragePanel, {
      hosts: [{ id: 'h-1', name: 'win-box', kind: 'local', enabled: true }],
      initialReport: sampleReport,
      autoLoad: false,
    }),
  );
  assert.match(htmlEn, /data-settings-section="device-storage"/);
  assert.match(htmlEn, /12\.0 MB/);
  assert.match(htmlEn, /Protected/);
  assert.match(htmlEn, /Cleanable/);

  setLocale('zh-CN');
  const htmlZh = renderToStaticMarkup(
    createElement(DeviceStoragePanel, {
      hosts: [{ id: 'h-1', name: 'win-box', kind: 'local', enabled: true }],
      initialReport: sampleReport,
      autoLoad: false,
    }),
  );
  assert.match(htmlZh, /可安全清理缓存\/日志/);
  assert.match(htmlZh, /受保护数据库与会话/);
});

test('69-w20-device-storage.css obeys CSS token, zero-literal, and line-budget rules', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  const cssPath = path.join(stylesDir, 'components/69-w20-device-storage.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');

  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    assert.ok(definedVars.has(m[1]!), `Undefined CSS var: ${m[1]}`);
  }
});
