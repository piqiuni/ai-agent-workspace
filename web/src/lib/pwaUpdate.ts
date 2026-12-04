import { desktopBridge, type KeyValueStore } from './desktop';

export const SW_SKIP_WAITING_MESSAGE = { type: 'SKIP_WAITING' } as const;
export const OFFLINE_DRAFT_STORAGE_PREFIX = 'sovrel.offlineDraft.';
const OFFLINE_DRAFT_INDEX_KEY = `${OFFLINE_DRAFT_STORAGE_PREFIX}__index__`;
export const MAX_OFFLINE_DRAFT_CHARS = 32_000;
export const MAX_OFFLINE_DRAFT_SNAPSHOTS = 24;
const MAX_ROLLBACK_GUIDE_CHARS = 500;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;

export interface ServiceWorkerLike {
  state?: string;
  postMessage(message: unknown): void;
  addEventListener?(type: 'statechange', listener: () => void): void;
  removeEventListener?(type: 'statechange', listener: () => void): void;
}

export interface ServiceWorkerRegistrationLike {
  waiting?: ServiceWorkerLike | null;
  installing?: ServiceWorkerLike | null;
  active?: ServiceWorkerLike | null;
  update?: () => Promise<void>;
  addEventListener?(type: 'updatefound', listener: () => void): void;
  removeEventListener?(type: 'updatefound', listener: () => void): void;
}

export interface ServiceWorkerContainerLike {
  controller?: ServiceWorkerLike | null;
  register(scriptURL: string, options?: { scope?: string }): Promise<ServiceWorkerRegistrationLike>;
  addEventListener?(type: 'controllerchange', listener: () => void): void;
  removeEventListener?(type: 'controllerchange', listener: () => void): void;
}

export interface PwaUpdateState {
  online: boolean;
  updateAvailable: boolean;
  applyingUpdate: boolean;
  dismissed: boolean;
  offlineDraftCount: number;
  lastOfflineAt: number | null;
  lastReconnectedAt: number | null;
}

export interface PwaUpdateControllerOptions {
  online?: boolean;
  storage?: KeyValueStore;
  serviceWorker?: ServiceWorkerContainerLike | null;
  reloadPage?: () => void;
  now?: () => number;
}

export interface PwaUpdateController {
  getState(): PwaUpdateState;
  subscribe(listener: (state: PwaUpdateState) => void): () => void;
  registerServiceWorker(scriptUrl?: string): Promise<ServiceWorkerRegistrationLike | null>;
  attachRegistration(registration: ServiceWorkerRegistrationLike): void;
  applyUpdate(): boolean;
  dismissUpdate(): void;
  checkForUpdate(): Promise<boolean>;
  setOnline(online: boolean): void;
  refreshOfflineDraftCount(): number;
  dispose(): void;
}

export interface OfflineDraftSnapshot {
  key: string;
  hostId: string;
  sessionId: string;
  text: string;
  savedAt: number;
  protectedOffline: true;
}

export type ReleaseSignatureStatus = 'verified' | 'unsigned' | 'unverified' | 'invalid';

export type ReleaseCheckStatus =
  | 'up_to_date'
  | 'update_available'
  | 'invalid_manifest'
  | 'not_configured';

export interface ReleaseManifestArtifact {
  platform: string;
  url: string;
  sha256: string;
  sizeBytes?: number;
}

export interface ReleaseManifestInput {
  version?: unknown;
  channel?: unknown;
  publishedAt?: unknown;
  sha256?: unknown;
  signatureStatus?: unknown;
  releaseNotesUrl?: unknown;
  rollbackGuide?: unknown;
  artifacts?: unknown;
}

export interface ReleaseManifestVerification {
  valid: boolean;
  readOnly: true;
  autoInstallAllowed: false;
  status: ReleaseCheckStatus;
  currentVersion: string;
  manifestVersion: string | null;
  channel: string | null;
  sha256Valid: boolean;
  signatureStatus: ReleaseSignatureStatus;
  errors: string[];
  warnings: string[];
  rollbackGuide: string | null;
}

function readDraftIndex(store: KeyValueStore): string[] {
  try {
    const raw = store.getItem(OFFLINE_DRAFT_INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is string =>
        typeof entry === 'string' &&
        entry.startsWith(OFFLINE_DRAFT_STORAGE_PREFIX) &&
        entry !== OFFLINE_DRAFT_INDEX_KEY,
    );
  } catch {
    return [];
  }
}

function writeDraftIndex(store: KeyValueStore, keys: string[]): void {
  try {
    if (keys.length === 0) {
      store.removeItem(OFFLINE_DRAFT_INDEX_KEY);
      return;
    }
    store.setItem(OFFLINE_DRAFT_INDEX_KEY, JSON.stringify(keys));
  } catch {
    // Storage quota errors must never crash offline UI.
  }
}

export function offlineDraftSnapshotKey(hostId: string, sessionId: string): string {
  if (!hostId.trim() || !sessionId.trim()) return '';
  return `${OFFLINE_DRAFT_STORAGE_PREFIX}${hostId.trim()}:${sessionId.trim()}`;
}

/**
 * Persist an unsent draft snapshot locally while offline. Snapshots are strictly
 * local-device records and are never auto-replayed over the network.
 */
export function saveOfflineDraftSnapshot(
  store: KeyValueStore,
  hostId: string,
  sessionId: string,
  text: string,
  now = Date.now(),
): OfflineDraftSnapshot | null {
  const key = offlineDraftSnapshotKey(hostId, sessionId);
  if (!key) return null;
  const bounded = text.slice(0, MAX_OFFLINE_DRAFT_CHARS);
  if (!bounded.trim()) {
    clearOfflineDraftSnapshot(store, hostId, sessionId);
    return null;
  }

  const snapshot: OfflineDraftSnapshot = {
    key,
    hostId: hostId.trim(),
    sessionId: sessionId.trim(),
    text: bounded,
    savedAt: Number.isFinite(now) ? now : Date.now(),
    protectedOffline: true,
  };

  try {
    store.setItem(key, JSON.stringify(snapshot));
  } catch {
    return snapshot;
  }

  const nextKeys = [key, ...readDraftIndex(store).filter((existing) => existing !== key)];
  while (nextKeys.length > MAX_OFFLINE_DRAFT_SNAPSHOTS) {
    const evicted = nextKeys.pop();
    if (evicted) {
      try {
        store.removeItem(evicted);
      } catch {
        // Best-effort eviction.
      }
    }
  }
  writeDraftIndex(store, nextKeys);
  return snapshot;
}

export function readOfflineDraftSnapshot(
  store: KeyValueStore,
  hostId: string,
  sessionId: string,
): OfflineDraftSnapshot | null {
  const key = offlineDraftSnapshotKey(hostId, sessionId);
  if (!key) return null;
  return parseOfflineDraftByKey(store, key);
}

function parseOfflineDraftByKey(store: KeyValueStore, key: string): OfflineDraftSnapshot | null {
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OfflineDraftSnapshot> | null;
    if (
      !parsed ||
      typeof parsed.hostId !== 'string' ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.text !== 'string' ||
      !parsed.text.trim()
    ) {
      return null;
    }
    return {
      key,
      hostId: parsed.hostId,
      sessionId: parsed.sessionId,
      text: parsed.text.slice(0, MAX_OFFLINE_DRAFT_CHARS),
      savedAt:
        typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt)
          ? parsed.savedAt
          : 0,
      protectedOffline: true,
    };
  } catch {
    return null;
  }
}

export function clearOfflineDraftSnapshot(
  store: KeyValueStore,
  hostId: string,
  sessionId: string,
): void {
  const key = offlineDraftSnapshotKey(hostId, sessionId);
  if (!key) return;
  try {
    store.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
  const remaining = readDraftIndex(store).filter((entry) => entry !== key);
  writeDraftIndex(store, remaining);
}

export function listOfflineDraftSnapshots(store: KeyValueStore): OfflineDraftSnapshot[] {
  const keys = readDraftIndex(store);
  const snapshots: OfflineDraftSnapshot[] = [];
  for (const key of keys) {
    const parsed = parseOfflineDraftByKey(store, key);
    if (parsed) snapshots.push(parsed);
  }
  return snapshots.sort((left, right) => right.savedAt - left.savedAt);
}

export function countProtectedOfflineDrafts(store: KeyValueStore): number {
  return listOfflineDraftSnapshots(store).length;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value.trim());
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const max = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < max; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNum = /^\d+$/.test(leftPart) ? Number(leftPart) : null;
    const rightNum = /^\d+$/.test(rightPart) ? Number(rightPart) : null;
    if (leftNum !== null && rightNum !== null) return leftNum > rightNum ? 1 : -1;
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

function isSafeHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Read-only release manifest verification contract (WP13.5).
 * Validates semver, 64-char SHA-256 hex digest, HTTPS artifact/notes links,
 * and signature metadata. Never downloads binaries or performs auto-install.
 */
export function verifyReleaseManifest(
  currentVersion: string,
  manifest: ReleaseManifestInput | null | undefined,
): ReleaseManifestVerification {
  const normalizedCurrent = typeof currentVersion === 'string' ? currentVersion.trim() : '';
  if (!manifest || typeof manifest !== 'object') {
    return {
      valid: false,
      readOnly: true,
      autoInstallAllowed: false,
      status: 'not_configured',
      currentVersion: normalizedCurrent,
      manifestVersion: null,
      channel: null,
      sha256Valid: false,
      signatureStatus: 'unverified',
      errors: [],
      warnings: ['release_manifest_not_configured'],
      rollbackGuide: null,
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const manifestVersion =
    typeof manifest.version === 'string' && manifest.version.trim()
      ? manifest.version.trim()
      : null;

  if (!parseSemver(normalizedCurrent)) {
    errors.push('invalid_current_version');
  }
  if (!manifestVersion || !parseSemver(manifestVersion)) {
    errors.push('invalid_version');
  }

  const sha256Valid = isValidSha256Hex(manifest.sha256);
  if (!sha256Valid) {
    errors.push('invalid_sha256');
  }

  const channel =
    typeof manifest.channel === 'string' && SAFE_CHANNEL_RE.test(manifest.channel.trim())
      ? manifest.channel.trim()
      : manifest.channel === undefined || manifest.channel === null
        ? null
        : (errors.push('invalid_channel'), null);

  let signatureStatus: ReleaseSignatureStatus = 'unverified';
  if (
    manifest.signatureStatus === 'verified' ||
    manifest.signatureStatus === 'unsigned' ||
    manifest.signatureStatus === 'unverified' ||
    manifest.signatureStatus === 'invalid'
  ) {
    signatureStatus = manifest.signatureStatus;
  } else {
    warnings.push('signature_status_unknown');
  }

  if (signatureStatus === 'invalid') {
    errors.push('invalid_signature');
  } else if (signatureStatus === 'unsigned' || signatureStatus === 'unverified') {
    warnings.push('release_not_signed');
  }

  if (manifest.releaseNotesUrl !== undefined && manifest.releaseNotesUrl !== null) {
    if (!isSafeHttpsUrl(manifest.releaseNotesUrl)) {
      errors.push('invalid_release_notes_url');
    }
  }

  if (manifest.artifacts !== undefined && manifest.artifacts !== null) {
    if (!Array.isArray(manifest.artifacts)) {
      errors.push('invalid_artifacts');
    } else {
      for (const entry of manifest.artifacts) {
        const artifact = entry as Partial<ReleaseManifestArtifact> | null;
        if (!artifact || typeof artifact !== 'object') {
          errors.push('invalid_artifact_entry');
          continue;
        }
        if (typeof artifact.platform !== 'string' || !artifact.platform.trim()) {
          errors.push('invalid_artifact_platform');
        }
        if (!isSafeHttpsUrl(artifact.url)) {
          errors.push('invalid_artifact_url');
        }
        if (!isValidSha256Hex(artifact.sha256)) {
          errors.push('invalid_artifact_sha256');
        }
      }
    }
  }

  const rollbackGuide =
    typeof manifest.rollbackGuide === 'string' && manifest.rollbackGuide.trim()
      ? manifest.rollbackGuide.trim().slice(0, MAX_ROLLBACK_GUIDE_CHARS)
      : null;

  if (errors.length > 0 || !manifestVersion) {
    return {
      valid: false,
      readOnly: true,
      autoInstallAllowed: false,
      status: 'invalid_manifest',
      currentVersion: normalizedCurrent,
      manifestVersion,
      channel,
      sha256Valid,
      signatureStatus,
      errors,
      warnings,
      rollbackGuide,
    };
  }

  const comparison = compareSemver(manifestVersion, normalizedCurrent);
  const status: ReleaseCheckStatus =
    comparison !== null && comparison > 0 ? 'update_available' : 'up_to_date';

  return {
    valid: true,
    readOnly: true,
    autoInstallAllowed: false,
    status,
    currentVersion: normalizedCurrent,
    manifestVersion,
    channel,
    sha256Valid,
    signatureStatus,
    errors,
    warnings,
    rollbackGuide,
  };
}

function defaultOnlineState(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function defaultServiceWorkerContainer(): ServiceWorkerContainerLike | null {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  return navigator.serviceWorker as unknown as ServiceWorkerContainerLike;
}

function defaultReloadPage(): void {
  if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
    window.location.reload();
  }
}

export function createPwaUpdateController(
  options: PwaUpdateControllerOptions = {},
): PwaUpdateController {
  const storage = options.storage ?? desktopBridge.storage;
  const swContainer =
    options.serviceWorker !== undefined
      ? options.serviceWorker
      : defaultServiceWorkerContainer();
  const reloadPage = options.reloadPage ?? defaultReloadPage;
  const now = options.now ?? (() => Date.now());

  const listeners = new Set<(state: PwaUpdateState) => void>();
  const cleanups: Array<() => void> = [];
  let registration: ServiceWorkerRegistrationLike | null = null;
  let waitingWorker: ServiceWorkerLike | null = null;
  let reloadOnControllerChange = false;
  let reloaded = false;
  let controllerListenerAttached = false;

  let state: PwaUpdateState = {
    online: options.online ?? defaultOnlineState(),
    updateAvailable: false,
    applyingUpdate: false,
    dismissed: false,
    offlineDraftCount: countProtectedOfflineDrafts(storage),
    lastOfflineAt: null,
    lastReconnectedAt: null,
  };

  const emit = (patch: Partial<PwaUpdateState>) => {
    const next: PwaUpdateState = { ...state, ...patch };
    if (
      next.online === state.online &&
      next.updateAvailable === state.updateAvailable &&
      next.applyingUpdate === state.applyingUpdate &&
      next.dismissed === state.dismissed &&
      next.offlineDraftCount === state.offlineDraftCount &&
      next.lastOfflineAt === state.lastOfflineAt &&
      next.lastReconnectedAt === state.lastReconnectedAt
    ) {
      return;
    }
    state = next;
    for (const listener of listeners) {
      listener(state);
    }
  };

  const markWaiting = (worker: ServiceWorkerLike) => {
    waitingWorker = worker;
    emit({
      updateAvailable: true,
      applyingUpdate: false,
      dismissed: false,
    });
  };

  const trackInstalling = (worker: ServiceWorkerLike | null | undefined) => {
    if (!worker || !worker.addEventListener) return;
    const onStateChange = () => {
      if (worker.state === 'installed' && swContainer?.controller) {
        markWaiting(worker);
      }
    };
    worker.addEventListener('statechange', onStateChange);
    cleanups.push(() => worker.removeEventListener?.('statechange', onStateChange));
  };

  const ensureControllerChangeListener = () => {
    if (controllerListenerAttached || !swContainer?.addEventListener) return;
    controllerListenerAttached = true;
    const onControllerChange = () => {
      if (!reloadOnControllerChange || reloaded) return;
      reloaded = true;
      reloadPage();
    };
    swContainer.addEventListener('controllerchange', onControllerChange);
    cleanups.push(() => swContainer.removeEventListener?.('controllerchange', onControllerChange));
  };

  const attachRegistration = (nextRegistration: ServiceWorkerRegistrationLike) => {
    registration = nextRegistration;
    ensureControllerChangeListener();
    if (nextRegistration.waiting) {
      markWaiting(nextRegistration.waiting);
    }
    if (nextRegistration.installing) {
      trackInstalling(nextRegistration.installing);
    }
    if (nextRegistration.addEventListener) {
      const onUpdateFound = () => {
        trackInstalling(nextRegistration.installing);
      };
      nextRegistration.addEventListener('updatefound', onUpdateFound);
      cleanups.push(() => nextRegistration.removeEventListener?.('updatefound', onUpdateFound));
    }
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async registerServiceWorker(scriptUrl = '/sw.js') {
      if (!swContainer) return null;
      const registered = await swContainer.register(scriptUrl, { scope: '/' });
      attachRegistration(registered);
      return registered;
    },
    attachRegistration,
    applyUpdate() {
      const target = waitingWorker ?? registration?.waiting ?? null;
      if (!target) return false;
      reloadOnControllerChange = true;
      emit({ applyingUpdate: true });
      target.postMessage(SW_SKIP_WAITING_MESSAGE);
      return true;
    },
    dismissUpdate() {
      emit({ dismissed: true });
    },
    async checkForUpdate() {
      if (!registration?.update) return false;
      try {
        await registration.update();
        if (registration.waiting && registration.waiting !== waitingWorker) {
          markWaiting(registration.waiting);
        }
        return true;
      } catch {
        return false;
      }
    },
    setOnline(online) {
      const stamp = now();
      const draftCount = countProtectedOfflineDrafts(storage);
      emit({
        online,
        offlineDraftCount: draftCount,
        lastOfflineAt: online ? state.lastOfflineAt : stamp,
        lastReconnectedAt: online && !state.online ? stamp : state.lastReconnectedAt,
      });
    },
    refreshOfflineDraftCount() {
      const count = countProtectedOfflineDrafts(storage);
      emit({ offlineDraftCount: count });
      return count;
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // Best-effort cleanup.
        }
      }
      listeners.clear();
      waitingWorker = null;
      registration = null;
      controllerListenerAttached = false;
    },
  };
}

export const pwaUpdateController = createPwaUpdateController();

export function attachBrowserPwaListeners(
  controller: PwaUpdateController = pwaUpdateController,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined =
    typeof window === 'undefined' ? undefined : window,
): () => void {
  if (!target) return () => {};
  const onOnline = () => controller.setOnline(true);
  const onOffline = () => controller.setOnline(false);
  target.addEventListener('online', onOnline);
  target.addEventListener('offline', onOffline);
  return () => {
    target.removeEventListener('online', onOnline);
    target.removeEventListener('offline', onOffline);
  };
}
