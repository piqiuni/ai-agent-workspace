import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/vaultCatalogs';
import '../src/i18n/settingsCatalogs';

import { VAULT_MAX_BYTES, VAULT_SCHEMA_VERSION } from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const {
  VaultBackupPanel,
  buildVaultFilename,
  parseVaultJsonInput,
} = await import('../src/views/settings/VaultBackupPanel');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');

test('vault helpers format backup filenames and enforce JSON + 2 MiB limits', () => {
  assert.equal(
    buildVaultFilename('2026-12-05T17:30:45.123Z'),
    'sovrel-vault-v1-20261205T173045Z.json',
  );
  assert.deepEqual(parseVaultJsonInput('   '), { ok: false, code: 'empty' });
  assert.deepEqual(parseVaultJsonInput('{broken json'), { ok: false, code: 'invalid_json' });
  assert.deepEqual(parseVaultJsonInput(`{"x":"${'a'.repeat(VAULT_MAX_BYTES + 16)}"}`), {
    ok: false,
    code: 'too_large',
  });
  const ok = parseVaultJsonInput('{"schemaVersion":"sovrel-vault-v1"}');
  assert.equal(ok.ok, true);
});

test('VaultBackupPanel renders bilingual security banner, export card, preview diffs, and report', () => {
  const samplePreview = {
    valid: true as const,
    schemaVersion: VAULT_SCHEMA_VERSION,
    exportedAt: '2026-12-05T17:00:00.000Z',
    appVersion: '0.1.55',
    sha256: 'a'.repeat(64),
    hosts: { add: ['Staging WS'], update: ['Prod SSH'], unchanged: ['Local'] },
    usageSettings: { hasChanges: true },
    plugins: {
      add: ['new-helper'],
      update: ['existing-plugin'],
      unchanged: [],
      invalid: [{ index: 2, id: 'sessions', reason: 'Reserved plugin id' }],
    },
    workspaces: { add: ['Prod App (Prod SSH: /srv/app)'], unchanged: [] },
  };
  const sampleReport = {
    restored: { hosts: 1, usageSettings: true, plugins: 1, workspaces: 1 },
    skipped: { hosts: 1, usageSettings: false, plugins: 1, workspaces: 0 },
    errors: [
      {
        section: 'plugins' as const,
        item: 'sessions',
        code: 'reserved_id',
        message: 'Plugin id is reserved',
      },
    ],
    sha256: 'a'.repeat(64),
    restoredAt: '2026-12-05T17:05:00.000Z',
  };

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(VaultBackupPanel, {
      initialPreview: samplePreview,
      initialReport: sampleReport,
    }),
  );
  assert.match(enHtml, /data-settings-section="vault-backup"/);
  assert.match(enHtml, /Never includes private keys or credentials/);
  assert.match(enHtml, /Export Sanitized Backup/);
  assert.match(enHtml, /SHA-256 verified/);
  assert.match(enHtml, /\+Staging WS/);
  assert.match(enHtml, /~Prod SSH/);
  assert.match(enHtml, /\+new-helper/);
  assert.match(enHtml, /!sessions/);
  assert.match(enHtml, /Restore Report/);
  assert.match(enHtml, /Plugin id is reserved/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(VaultBackupPanel, {
      initialPreview: samplePreview,
      initialReport: sampleReport,
    }),
  );
  assert.match(zhHtml, /数据保险箱（脱敏备份与恢复）/);
  assert.match(zhHtml, /绝不含私钥与凭据/);
  assert.match(zhHtml, /SHA-256 校验通过/);
  assert.match(zhHtml, /恢复完成报告/);
  assert.doesNotMatch(zhHtml, /⟦/);
});

test('SettingsDrawer security group mounts VaultBackupPanel cleanly alongside existing sections', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const html = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u-vault', username: 'alice', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async (h) => h,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'security',
    }),
  );

  for (const section of ['device-pairing', 'remote-entry', 'labs', 'users', 'vault-backup']) {
    assert.equal(
      (html.match(new RegExp(`data-settings-section="${section}"`, 'g')) ?? []).length,
      1,
      `Expected section ${section} once in SecurityPanel`,
    );
  }
});

test('vault stylesheet contains zero literal colors', () => {
  const vaultCss = loadCss('components/41-vault-backup.css');
  assert.doesNotMatch(vaultCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
