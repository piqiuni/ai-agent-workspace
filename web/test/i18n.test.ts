import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MessageKey } from '../src/i18n/types';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

Object.assign(globalThis, { localStorage: new MemoryStorage() });

const { zhCN } = await import('../src/i18n/locales/zh-CN');
const { enUS } = await import('../src/i18n/locales/en-US');
const {
  getLocale,
  setLocale,
  translate,
} = await import('../src/i18n/store');

const NEW_DIALOG_KEYS: MessageKey[] = [
  'dialog.approval.listed',
  'dialog.approval.runningCount',
  'dialog.approval.showingRunning',
  'dialog.approval.reconnectedNotice',
  'dialog.approval.error.delegations',
  'dialog.approval.error.hostHistory',
  'dialog.approval.error.sessionFailures',
  'dialog.approval.error.turnActivity',
  'dialog.approval.error.pending',
  'dialog.approval.error.check',
  'dialog.projectImport.error.hostProjects',
  'dialog.projectImport.error.hostSessions',
  'dialog.projectImport.state.new',
  'dialog.projectImport.state.registeredUnassigned',
  'dialog.projectImport.state.partiallyImported',
  'dialog.projectImport.state.imported',
  'dialog.fork.creating',
  'dialog.fork.failed',
  'dialog.newSession.codexReadinessAuthRequired',
  'dialog.newSession.codexReadinessAuthRequiredDetail',
  'dialog.newSession.codexReadinessHostKey',
  'dialog.newSession.codexReadinessHostKeyDetail',
  'dialog.newSession.codexReadinessUnreachable',
  'dialog.newSession.codexReadinessUnreachableDetail',
  'dialog.newSession.codexReadinessTimeout',
  'dialog.newSession.codexReadinessTimeoutDetail',
  'dialog.newSession.codexReadinessInternal',
  'dialog.newSession.codexReadinessInternalDetail',
  'dialog.newSession.codexReadinessFailed',
  'dialog.newSession.codexReadinessFailedDetail',
  'dialog.host.telemetryFresh',
  'dialog.host.telemetryStale',
  'dialog.host.telemetryOffline',
  'dialog.host.telemetryUnsupported',
  'dialog.host.telemetryError',
  'dialog.host.probeKindDisabled',
  'dialog.host.probeKindLoginRequired',
  'dialog.host.probeKindHostKey',
  'dialog.host.probeKindUnreachable',
  'dialog.host.probeKindTimeout',
  'dialog.host.probeKindCliMissing',
  'dialog.host.probeKindProtocolError',
  'dialog.host.probeKindInternal',
  'dialog.host.probeKindNotConfigured',
  'dialog.host.probeKindUnsupportedHost',
  'dialog.host.probeKindTransport',
  'dialog.host.probeKindFailed',
  'dialog.host.providerProbeDetailCliMissing',
  'dialog.host.providerProbeDetailNotConfigured',
  'dialog.host.providerProbeDetailUnsupportedHost',
  'dialog.host.providerProbeDetailAuthRequired',
  'dialog.host.providerProbeDetailHostKey',
  'dialog.host.providerProbeDetailUnreachable',
  'dialog.host.providerProbeDetailTimeout',
  'dialog.host.providerProbeDetailTransport',
  'dialog.host.providerProbeDetailInternal',
  'dialog.host.providerProbeDetailFailed',
  'dialog.host.pathStateUnset',
  'dialog.host.pathStateNotChecked',
  'dialog.host.pathStateResolves',
  'dialog.host.pathStateMissing',
  'dialog.host.pathStateUnsupported',
  'dialog.host.pathStateDisabled',
  'dialog.host.pathStateTimeout',
  'dialog.host.pathStateError',
  'dialog.host.pathStateInvalid',
  'dialog.host.pathReferenceTitle',
  'dialog.host.probeCached',
  'dialog.host.availabilityAvailable',
  'dialog.host.availabilityMissing',
  'dialog.host.availabilityUnsupported',
  'dialog.host.availabilityUnknown',
  'dialog.host.skippedWildcard',
  'dialog.host.skippedDuplicate',
  'dialog.host.skippedInvalid',
];

const LOCALIZED_HELPER_KEYS: MessageKey[] = [
  'dialog.approval.scanUnobserved',
  'dialog.approval.emptyUnavailable',
  'dialog.approval.emptyChecking',
  'dialog.approval.emptyNoHosts',
  'dialog.approval.emptyNoSupported',
  'dialog.approval.emptyNoAvailable',
  'dialog.approval.emptyNone',
  'dialog.approval.hostProblemOffline',
  'dialog.approval.hostProblemAuthRequired',
  'dialog.approval.hostProblemHostKey',
  'dialog.approval.hostProblemDisabled',
  'dialog.approval.hostProblemUnobserved',
  'dialog.approval.sessionFallbackTitle',
  'dialog.approval.history.unavailable',
  'dialog.approval.history.checking',
  'dialog.approval.history.empty',
  'dialog.approval.history.loginRequired',
  'dialog.approval.history.hostKey',
  'dialog.approval.history.offline',
  'dialog.approval.history.recovered',
  'dialog.approval.history.providerLogin',
  'dialog.approval.history.hostKeyDetail',
  'dialog.approval.history.unreachable',
  'dialog.approval.history.timeout',
  'dialog.approval.history.cliMissing',
  'dialog.approval.history.protocolError',
  'dialog.approval.history.failed',
  'dialog.approval.history.restored',
  'dialog.approval.history.reconnectDisabled',
  'dialog.approval.history.reconnectAuthRequired',
  'dialog.approval.history.reconnectHostKey',
  'dialog.approval.history.reconnectTimeout',
  'dialog.approval.history.reconnectCliMissing',
  'dialog.approval.history.reconnectProtocolError',
  'dialog.approval.history.reconnectUnreachable',
  'dialog.approval.history.reconnectFailed',
  'dialog.approval.sessionFailures.unavailable',
  'dialog.approval.sessionFailures.checking',
  'dialog.approval.sessionFailures.empty',
  'dialog.approval.sessionFailures.turnFailed',
  'dialog.approval.turnActivity.unavailable',
  'dialog.approval.turnActivity.checking',
  'dialog.approval.turnActivity.observedEmpty',
  'dialog.approval.turnActivity.empty',
  'dialog.delegation.blocker.sourceAgent',
  'dialog.delegation.blocker.targetHost',
  'dialog.delegation.blocker.verifiedWorkspace',
  'dialog.delegation.blocker.advertisedProvider',
  'dialog.delegation.blocker.validProvider',
  'dialog.delegation.blocker.hostProvider',
  'dialog.delegation.blocker.permission',
  'dialog.delegation.blocker.task',
  'dialog.delegation.blocker.taskTooLong',
  'dialog.delegation.blocker.acceptanceProfiles',
  'dialog.delegation.blocker.duplicateProfiles',
  'dialog.projectImport.warning.hostUnavailable',
  'dialog.projectImport.warning.broadRootOne',
  'dialog.projectImport.warning.broadRoots',
  'dialog.projectImport.folderFallbackWorkspace',
  'dialog.projectImport.folderFallbackChats',
  'settings.providerAuth.sshAuthRequired',
  'settings.providerAuth.sshAuthRequiredDetail',
  'settings.providerAuth.hostKey',
  'settings.providerAuth.hostKeyDetail',
  'settings.providerAuth.unreachable',
  'settings.providerAuth.unreachableDetail',
  'settings.providerAuth.probeTimeout',
  'settings.providerAuth.probeTimeoutDetail',
  'settings.providerAuth.probeFailed',
  'settings.providerAuth.probeFailedDetail',
  'settings.providerAuth.cliCheckFailed',
  'settings.providerAuth.cliCheckFailedDetail',
];

const RAW_FALLBACK_AUDITS: Array<{ file: string; literals: string[] }> = [
  {
    file: 'ApprovalInboxDialog.tsx',
    literals: [
      'Could not read delegation results',
      'Could not read Host history',
      'Could not read session failures',
      'Could not read turn activity',
      'Could not read pending approvals',
      'Could not check pending approvals',
      'Host reconnected',
      ' listed',
      '} running',
      'Showing {',
    ],
  },
  {
    file: 'DelegationComposeDialog.tsx',
    literals: ['Could not load Agents', 'Could not create the delegation plan'],
  },
  {
    file: 'ForkDialogs.tsx',
    literals: [
      'Could not load workspaces',
      'Could not prepare a fork preview',
      'Could not create the fork',
      ': fork.state}',
    ],
  },
  {
    file: 'ProjectImportDialog.tsx',
    literals: [
      'project metadata is unavailable',
      'session metadata is unavailable',
      'Could not load import candidates',
      'Select at least one project or Workspace to import.',
      'Choose an existing project.',
      'Could not import projects',
    ],
  },
  {
    file: 'HostDialog.tsx',
    literals: [
      'codex app-server proxy on this machine',
      'proxy through an SSH target',
      'connect to an existing app-server',
      'Syncable profile',
      'Local only',
      'wildcard skipped',
      'duplicate skipped',
      'invalid skipped',
      'placeholder="optional"',
      'probe cached',
    ],
  },
];

test('newly localized dialog keys carry copy in both catalogs', () => {
  for (const key of NEW_DIALOG_KEYS) {
    for (const [locale, catalog] of [
      ['zh-CN', zhCN],
      ['en-US', enUS],
    ] as const) {
      const value = catalog[key];
      assert.equal(typeof value, 'string', `${locale} ${key}`);
      assert.ok(value.trim().length > 0, `${locale} ${key} is empty`);
    }
  }
});

test('localized helper keys carry copy in both catalogs', () => {
  for (const key of LOCALIZED_HELPER_KEYS) {
    for (const [locale, catalog] of [
      ['zh-CN', zhCN],
      ['en-US', enUS],
    ] as const) {
      const value = catalog[key];
      assert.equal(typeof value, 'string', `${locale} ${key}`);
      assert.ok(value.trim().length > 0, `${locale} ${key} is empty`);
    }
  }
});

test('touched dialog views no longer carry the replaced raw fallbacks', () => {
  const viewsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'views');
  for (const { file, literals } of RAW_FALLBACK_AUDITS) {
    const source = readFileSync(join(viewsDir, file), 'utf8');
    for (const literal of literals) {
      assert.ok(!source.includes(literal), `${file} still contains ${literal}`);
    }
  }
});

test('zh-CN and en-US catalogs have exactly the same keys', () => {
  const zhKeys = Object.keys(zhCN).sort();
  const enKeys = Object.keys(enUS).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(zhKeys.length > 400, `expected a broad catalog, found ${zhKeys.length}`);
});

test('every catalog value is non-empty and has no missing marker', () => {
  for (const [locale, catalog] of [
    ['zh-CN', zhCN],
    ['en-US', enUS],
  ] as const) {
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, 'string', `${locale} ${key}`);
      assert.ok(value.trim().length > 0, `${locale} ${key} is empty`);
      assert.doesNotMatch(value, /⟦|undefined/, `${locale} ${key}`);
    }
  }
});

test('the default locale is zh-CN', () => {
  assert.equal(getLocale(), 'zh-CN');
  assert.equal(translate('zh-CN', 'common.action.save'), '保存');
});

test('switching locale persists codex.prefs.locale', () => {
  setLocale('en-US');
  assert.equal(getLocale(), 'en-US');
  assert.equal(
    (globalThis as { localStorage: MemoryStorage }).localStorage.getItem(
      'codex.prefs.locale',
    ),
    'en-US',
  );
  assert.equal(translate('en-US', 'common.action.save'), 'Save');
  setLocale('zh-CN');
  assert.equal(
    (globalThis as { localStorage: MemoryStorage }).localStorage.getItem(
      'codex.prefs.locale',
    ),
    'zh-CN',
  );
});

test('sentence placeholders are replaced whole', () => {
  assert.equal(
    translate('zh-CN', 'workspace.onboarding.stats', {
      hosts: 2,
      sessions: 7,
    }),
    '已配置 2 个 Host · 已索引 7 个会话',
  );
  assert.equal(
    translate('en-US', 'workspace.onboarding.stats', {
      hosts: 2,
      sessions: 7,
    }),
    '2 hosts configured · 7 sessions indexed',
  );
});

test('an unknown key is visible as a marker instead of silent English', () => {
  const value = translate('zh-CN', 'does.not.exist' as never);
  assert.match(value, /⟦does\.not\.exist⟧/);
});
