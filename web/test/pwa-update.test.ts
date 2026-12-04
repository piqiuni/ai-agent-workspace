import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { KeyValueStore } from '../src/lib/desktop';
import { isWriteMutationMethod, offlineWriteBlockedMessage } from '../src/lib/offlineShell';
import {
  attachBrowserPwaListeners,
  clearOfflineDraftSnapshot,
  compareSemver,
  countProtectedOfflineDrafts,
  createPwaUpdateController,
  isValidSha256Hex,
  listOfflineDraftSnapshots,
  MAX_OFFLINE_DRAFT_CHARS,
  MAX_OFFLINE_DRAFT_SNAPSHOTS,
  readOfflineDraftSnapshot,
  saveOfflineDraftSnapshot,
  SW_SKIP_WAITING_MESSAGE,
  verifyReleaseManifest,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
} from '../src/lib/pwaUpdate';

Object.assign(globalThis, { React });
const { PwaUpdateBanner } = await import('../src/components/PwaUpdateBanner');

const here = path.dirname(fileURLToPath(import.meta.url));
const VALID_SHA256 = 'a'.repeat(64);

function createMemoryStore(): KeyValueStore {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

test('PWA update controller requires explicit SKIP_WAITING confirmation before reloading', async () => {
  const store = createMemoryStore();
  const posted: unknown[] = [];
  let reloadCount = 0;
  let updateFoundListener: (() => void) | null = null;
  let stateChangeListener: (() => void) | null = null;
  let controllerChangeListener: (() => void) | null = null;

  const installingWorker: ServiceWorkerLike = {
    state: 'installing',
    postMessage(message) {
      posted.push(message);
    },
    addEventListener(_type, listener) {
      stateChangeListener = listener;
    },
    removeEventListener() {
      stateChangeListener = null;
    },
  };

  const registration: ServiceWorkerRegistrationLike = {
    waiting: null,
    installing: null,
    addEventListener(_type, listener) {
      updateFoundListener = listener;
    },
    removeEventListener() {
      updateFoundListener = null;
    },
  };

  const container: ServiceWorkerContainerLike = {
    controller: { postMessage() {} },
    async register() {
      return registration;
    },
    addEventListener(_type, listener) {
      controllerChangeListener = listener;
    },
    removeEventListener() {
      controllerChangeListener = null;
    },
  };

  const controller = createPwaUpdateController({
    online: true,
    storage: store,
    serviceWorker: container,
    reloadPage: () => {
      reloadCount += 1;
    },
  });

  await controller.registerServiceWorker('/sw.js');
  assert.equal(controller.getState().updateAvailable, false);
  assert.equal(controller.applyUpdate(), false);

  // Unexpected controllerchange without explicit user action must not force reload.
  controllerChangeListener?.();
  assert.equal(reloadCount, 0);

  // Simulate new service worker installing and moving to installed (waiting).
  registration.installing = installingWorker;
  updateFoundListener?.();
  installingWorker.state = 'installed';
  stateChangeListener?.();

  assert.equal(controller.getState().updateAvailable, true);
  assert.equal(controller.getState().dismissed, false);
  assert.equal(reloadCount, 0);

  // Dismissing hides the prompt without posting SKIP_WAITING.
  controller.dismissUpdate();
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(posted, []);

  // Explicit user confirmation posts SKIP_WAITING and reloads once on controllerchange.
  assert.equal(controller.applyUpdate(), true);
  assert.deepEqual(posted, [SW_SKIP_WAITING_MESSAGE]);
  assert.equal(controller.getState().applyingUpdate, true);
  controllerChangeListener?.();
  controllerChangeListener?.();
  assert.equal(reloadCount, 1);

  controller.dispose();
});

test('offline draft snapshots protect unsent local drafts with bounds and eviction', () => {
  const store = createMemoryStore();
  const oversized = 'x'.repeat(MAX_OFFLINE_DRAFT_CHARS + 500);
  const saved = saveOfflineDraftSnapshot(store, 'host-1', 'sess-1', oversized, 1000);
  assert.ok(saved);
  assert.equal(saved.text.length, MAX_OFFLINE_DRAFT_CHARS);
  assert.equal(saved.protectedOffline, true);

  const restored = readOfflineDraftSnapshot(store, 'host-1', 'sess-1');
  assert.equal(restored?.text.length, MAX_OFFLINE_DRAFT_CHARS);
  assert.equal(countProtectedOfflineDrafts(store), 1);

  // Blank text clears the protected draft snapshot.
  assert.equal(saveOfflineDraftSnapshot(store, 'host-1', 'sess-1', '   ', 1005), null);
  assert.equal(readOfflineDraftSnapshot(store, 'host-1', 'sess-1'), null);
  assert.equal(countProtectedOfflineDrafts(store), 0);

  // Exceeding MAX_OFFLINE_DRAFT_SNAPSHOTS evicts oldest entries.
  for (let i = 0; i < MAX_OFFLINE_DRAFT_SNAPSHOTS + 4; i += 1) {
    saveOfflineDraftSnapshot(store, 'host-1', `sess-${i}`, `draft ${i}`, 2000 + i);
  }
  const all = listOfflineDraftSnapshots(store);
  assert.equal(all.length, MAX_OFFLINE_DRAFT_SNAPSHOTS);
  assert.equal(all[0]?.sessionId, `sess-${MAX_OFFLINE_DRAFT_SNAPSHOTS + 3}`);
  assert.equal(readOfflineDraftSnapshot(store, 'host-1', 'sess-0'), null);

  clearOfflineDraftSnapshot(store, 'host-1', `sess-${MAX_OFFLINE_DRAFT_SNAPSHOTS + 3}`);
  assert.equal(countProtectedOfflineDrafts(store), MAX_OFFLINE_DRAFT_SNAPSHOTS - 1);
});

test('offline write guard blocks mutations offline and browser listeners track transitions', () => {
  assert.equal(isWriteMutationMethod('POST'), true);
  assert.equal(isWriteMutationMethod('delete'), true);
  assert.equal(isWriteMutationMethod('GET'), false);
  assert.match(offlineWriteBlockedMessage('POST', false) ?? '', /draft stays saved locally/i);
  assert.equal(offlineWriteBlockedMessage('POST', true), null);
  assert.equal(offlineWriteBlockedMessage('GET', false), null);

  const store = createMemoryStore();
  saveOfflineDraftSnapshot(store, 'local', 's1', 'unsent message', 500);
  let tick = 1000;
  const controller = createPwaUpdateController({
    online: true,
    storage: store,
    serviceWorker: null,
    now: () => {
      tick += 50;
      return tick;
    },
  });

  const handlers = new Map<string, () => void>();
  const detach = attachBrowserPwaListeners(controller, {
    addEventListener(type, listener) {
      handlers.set(type, listener as () => void);
    },
    removeEventListener(type) {
      handlers.delete(type);
    },
  });

  handlers.get('offline')?.();
  assert.equal(controller.getState().online, false);
  assert.equal(controller.getState().offlineDraftCount, 1);
  assert.equal(controller.getState().lastOfflineAt, 1050);

  handlers.get('online')?.();
  assert.equal(controller.getState().online, true);
  assert.equal(controller.getState().lastReconnectedAt, 1100);

  detach();
  assert.equal(handlers.size, 0);
  controller.dispose();
});

test('verifyReleaseManifest validates semver, 64-hex SHA-256, signatures, and stays read-only', () => {
  assert.equal(isValidSha256Hex(VALID_SHA256), true);
  assert.equal(isValidSha256Hex('a'.repeat(63)), false);
  assert.equal(isValidSha256Hex('z'.repeat(64)), false);
  assert.equal(compareSemver('0.2.0', '0.1.22'), 1);
  assert.equal(compareSemver('0.1.22', '0.1.22'), 0);
  assert.equal(compareSemver('0.1.22-rc.1', '0.1.22'), -1);

  const unconfigured = verifyReleaseManifest('0.1.22', null);
  assert.equal(unconfigured.valid, false);
  assert.equal(unconfigured.readOnly, true);
  assert.equal(unconfigured.autoInstallAllowed, false);
  assert.equal(unconfigured.status, 'not_configured');

  const update = verifyReleaseManifest('0.1.22', {
    version: '0.2.0',
    channel: 'stable',
    sha256: VALID_SHA256,
    signatureStatus: 'verified',
    releaseNotesUrl: 'https://github.com/piqiuni/ai-agent-workspace/releases/tag/v0.2.0',
    rollbackGuide: 'Re-install v0.1.22 MSI if needed.',
    artifacts: [
      {
        platform: 'windows-x86_64',
        url: 'https://github.com/piqiuni/ai-agent-workspace/releases/download/v0.2.0/Sovrel.msi',
        sha256: VALID_SHA256,
      },
    ],
  });
  assert.equal(update.valid, true);
  assert.equal(update.readOnly, true);
  assert.equal(update.autoInstallAllowed, false);
  assert.equal(update.status, 'update_available');
  assert.equal(update.sha256Valid, true);
  assert.equal(update.signatureStatus, 'verified');
  assert.deepEqual(update.errors, []);
  assert.deepEqual(update.warnings, []);

  const upToDate = verifyReleaseManifest('0.2.0', {
    version: '0.2.0',
    sha256: VALID_SHA256,
    signatureStatus: 'unsigned',
  });
  assert.equal(upToDate.valid, true);
  assert.equal(upToDate.status, 'up_to_date');
  assert.deepEqual(upToDate.warnings, ['release_not_signed']);

  const invalid = verifyReleaseManifest('0.1.22', {
    version: 'not-semver',
    sha256: 'short',
    signatureStatus: 'invalid',
    releaseNotesUrl: 'javascript:alert(1)',
    artifacts: [{ platform: 'win', url: 'http://insecure.example/app.exe', sha256: 'bad' }],
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.readOnly, true);
  assert.equal(invalid.autoInstallAllowed, false);
  assert.equal(invalid.status, 'invalid_manifest');
  assert.ok(invalid.errors.includes('invalid_version'));
  assert.ok(invalid.errors.includes('invalid_sha256'));
  assert.ok(invalid.errors.includes('invalid_signature'));
  assert.ok(invalid.errors.includes('invalid_release_notes_url'));
  assert.ok(invalid.errors.includes('invalid_artifact_url'));
  assert.ok(invalid.errors.includes('invalid_artifact_sha256'));
});

test('PwaUpdateBanner renders offline and update states cleanly in en-US and zh-CN', () => {
  setLocale('en-US');

  const idleMarkup = renderToStaticMarkup(
    createElement(PwaUpdateBanner, {
      stateOverride: {
        online: true,
        updateAvailable: false,
        applyingUpdate: false,
        dismissed: false,
        offlineDraftCount: 0,
        lastOfflineAt: null,
        lastReconnectedAt: null,
      },
    }),
  );
  assert.equal(idleMarkup, '');

  const offlineMarkup = renderToStaticMarkup(
    createElement(PwaUpdateBanner, {
      stateOverride: {
        online: false,
        updateAvailable: false,
        applyingUpdate: false,
        dismissed: false,
        offlineDraftCount: 2,
        lastOfflineAt: 1000,
        lastReconnectedAt: null,
      },
    }),
  );
  assert.match(offlineMarkup, /data-pwa-banner="offline"/);
  assert.match(offlineMarkup, /You are offline/);
  assert.match(offlineMarkup, /2 local draft\(s\) protected/);

  setLocale('zh-CN');
  const updateMarkup = renderToStaticMarkup(
    createElement(PwaUpdateBanner, {
      stateOverride: {
        online: true,
        updateAvailable: true,
        applyingUpdate: false,
        dismissed: false,
        offlineDraftCount: 0,
        lastOfflineAt: null,
        lastReconnectedAt: null,
      },
    }),
  );
  assert.match(updateMarkup, /data-pwa-banner="update"/);
  assert.match(updateMarkup, /检测到新版本/);
  assert.match(updateMarkup, /刷新更新/);
  assert.match(updateMarkup, /data-pwa-action="refresh-update"/);
  assert.match(updateMarkup, /data-pwa-action="dismiss-update"/);

  setLocale('en-US');
});

test('37-pwa-update.css stays <= 800 lines with zero color literals and only defined theme tokens', () => {
  const stylesRoot = path.resolve(here, '../src/styles');
  const themeCss = fs.readFileSync(path.join(stylesRoot, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const lightBlock = themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(darkBlock && lightBlock, 'theme.css must define dark and light token blocks');

  const extractDefs = (block: string) =>
    new Set([...block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]));
  const darkVars = extractDefs(darkBlock);
  const lightVars = extractDefs(lightBlock);

  const raw = fs.readFileSync(path.join(stylesRoot, 'components/37-pwa-update.css'), 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800, '37-pwa-update.css must stay <= 800 lines');

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'must not contain raw hex colors');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    'must not contain raw rgb()/hsl() color literals',
  );

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((match) => match[1])),
  ];
  assert.ok(usedVars.length > 0, '37-pwa-update.css must consume theme.css CSS tokens');
  const undefinedInDark = usedVars.filter((name) => !darkVars.has(name));
  const undefinedInLight = usedVars.filter(
    (name) => !lightVars.has(name) && !darkVars.has(name),
  );
  assert.deepEqual(undefinedInDark, [], 'every CSS variable must exist in theme.css :root');
  assert.deepEqual(undefinedInLight, [], 'every CSS variable must be defined for light theme');
});
