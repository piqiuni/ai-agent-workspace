import { buildPopoutUrl } from './popoutRoute';
import { MEMORY_TRIM_EVENT } from './transcriptWindow';
import {
  createBrowserNotificationBridge,
  createTauriNotificationBridge,
  type DesktopNotificationBridge,
} from './desktopNotifications';

export type {
  NotificationCapabilities,
  NotificationKind,
  NotificationSettings,
  NotificationTarget,
  NotificationTestResult,
} from './desktopNotifications';

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface QuickComposeShortcutStatus {
  shortcut: string;
  registered: boolean;
  /** Stable desktop state: registered | conflict | unavailable | disabled. */
  status?: 'registered' | 'conflict' | 'unavailable' | 'disabled';
  error: string | null;
}

export interface GatewayStatus {
  phase: 'starting' | 'ready' | 'failed' | 'stopped';
  message: string | null;
  logPath: string;
  baseUrl: string | null;
  managed: boolean;
  /** Version reported by the Gateway `/api/health` endpoint. */
  version: string | null;
  /** Desktop shell product version. */
  productVersion: string | null;
  /** Quick Compose global shortcut registration status reported by the desktop shell. */
  quickComposeShortcut?: QuickComposeShortcutStatus | null;
}

export interface OpenLogsResult {
  ok: boolean;
  path: string | null;
  error: { code: string; message: string } | null;
}

/**
 * Counts the native shell renders on the tray and broadcasts to the UI. They
 * are projections of Hub snapshots; the shell never derives or answers
 * approvals from them.
 */
export interface AttentionSnapshot {
  approvals: number;
  failures: number;
  completed: number;
  running: number;
  muted: boolean;
  /** Provider-scoped terminal evidence; older shells may omit this field. */
  completionSources?: CompletionSource[];
}

export interface CompletionSource {
  provider: string;
  source: string;
  reliable: boolean;
}

export interface DelegationCapabilityIssueInput {
  userId: string;
  sourceAgentId: string;
  sourceHostId: string;
  sourceSessionId: string;
}

export interface IssuedDelegationCapability {
  filePath: string;
  nonce: string;
  expiresAt: number;
  /** False only when the Gateway verified POSIX 0600/0700 permissions. */
  aclUnverified: boolean;
}

export const SECRET_BUNDLE_LOOPBACK_ORIGIN = 'http://127.0.0.1:8060';

export type SecretBundleIpcScopeType = 'profile' | 'provider' | 'host';

export interface SecretBundleEntryInput {
  name: string;
  kind: string;
  value: string;
}

export interface SecretBundleSealRecipientInput {
  recipientDeviceId: string;
  recipientKeyEpoch: number;
  recipientX25519PublicKey: string;
  keyFingerprint?: string;
}

export interface SecretBundleSealUploadInput {
  mode: 'create' | 'rekey';
  bundleId?: string;
  expectedRevision?: number;
  currentKeyEpoch?: number;
  scopeType: SecretBundleIpcScopeType;
  scopeId: string;
  entries: SecretBundleEntryInput[];
  recipients: SecretBundleSealRecipientInput[];
}

export interface SecretBundleSealUploadResult {
  bundleId: string;
  scopeType: SecretBundleIpcScopeType;
  scopeId: string;
  revision: number;
  keyEpoch: number;
  recipientCount: number;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  manifestTranscriptHash: string;
  createdAt: number;
}

export interface SecretBundleFetchUnsealInput {
  bundleId: string;
  revision?: number;
  scopeType?: SecretBundleIpcScopeType;
  scopeId?: string;
  senderKeyFingerprint?: string;
  keysOnly?: boolean;
}

export interface SecretBundleEntrySummary {
  name: string;
  kind: string;
  valueLength: number;
}

export interface SecretBundleFetchUnsealResult {
  bundleId: string;
  scopeType: SecretBundleIpcScopeType;
  scopeId: string;
  revision: number;
  keyEpoch: number;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  manifestTranscriptHash: string;
  keysOnly: boolean;
  entrySummaries: SecretBundleEntrySummary[];
  entries?: SecretBundleEntryInput[];
}

export type SecretBundleIpcOutcome<T> =
  | { status: 'ok'; data: T }
  | { status: 'unsupported'; code: 'native_loopback_required'; reason: string }
  | { status: 'error'; code: string };

export interface DesktopSecretBundleBridge {
  isSupported(): boolean;
  sealUpload(
    input: SecretBundleSealUploadInput,
  ): Promise<SecretBundleIpcOutcome<SecretBundleSealUploadResult>>;
  fetchUnseal(
    input: SecretBundleFetchUnsealInput,
  ): Promise<SecretBundleIpcOutcome<SecretBundleFetchUnsealResult>>;
}

export function isSecretBundleLoopbackOrigin(origin?: string | null): boolean {
  return origin === SECRET_BUNDLE_LOOPBACK_ORIGIN;
}

const SECRET_BUNDLE_UNSUPPORTED_REASON =
  'SecretBundle seal/unseal is restricted to the local native desktop shell on http://127.0.0.1:8060.';

function unsupportedSecretBundleOutcome<T>(): SecretBundleIpcOutcome<T> {
  return {
    status: 'unsupported',
    code: 'native_loopback_required',
    reason: SECRET_BUNDLE_UNSUPPORTED_REASON,
  };
}

function safeSecretBundleErrorCode(cause: unknown, fallback: string): string {
  const raw =
    cause &&
    typeof cause === 'object' &&
    typeof (cause as { code?: unknown }).code === 'string'
      ? (cause as { code: string }).code
      : typeof cause === 'string'
        ? cause
        : '';
  return /^[a-z0-9_]{1,64}$/.test(raw) ? raw : fallback;
}

function resolveWindowOrigin(target?: Window): string | null {
  const browserWindow = target ?? (typeof window === 'undefined' ? undefined : window);
  try {
    return browserWindow?.location?.origin ?? null;
  } catch {
    return null;
  }
}

function createUnsupportedSecretBundleBridge(): DesktopSecretBundleBridge {
  return {
    isSupported: () => false,
    async sealUpload() {
      return unsupportedSecretBundleOutcome();
    },
    async fetchUnseal() {
      return unsupportedSecretBundleOutcome();
    },
  };
}

export interface DesktopWindowController {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  subscribeMaximized(handler: (maximized: boolean) => void): Promise<() => void>;
  startDragging(): Promise<void>;
}

export interface NativeWindowHandle {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  startDragging(): Promise<void>;
  onResized(handler: () => void): Promise<() => void>;
}

export type WindowEventListen = <T>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<() => void>;

export const WINDOW_MAXIMIZED_EVENT = 'window-maximized-changed';

export interface DesktopBridge {
  storage: KeyValueStore;
  /** True only when the native Tauri shell owns this WebView. */
  hasNativeShell: boolean;
  window?: DesktopWindowController;
  copyText(text: string): Promise<void>;
  openExternal(url: string): void;
  gatewayStatus?: () => Promise<GatewayStatus | null>;
  restartGateway?: () => Promise<GatewayStatus | null>;
  /** Native quit path; false means the command is unavailable. */
  quitApp?: () => Promise<boolean>;
  /** Open the Gateway log directory through the platform file browser. */
  openLogsDir?: () => Promise<OpenLogsResult | null>;
  /** Hide the native Quick Compose window. */
  hideQuickCompose?: () => Promise<void>;
  /** Open a single conversation in an isolated secondary window (or new tab on web). */
  openSessionWindow?: (params: {
    hostId: string;
    sessionId: string;
    title?: string | null;
  }) => Promise<boolean>;
  /** Latest native attention snapshot, used to seed the badge after a reload. */
  attentionSnapshot?: () => Promise<AttentionSnapshot | null>;
  setAttentionMuted?: (muted: boolean) => Promise<void>;
  /** Clear the unacknowledged completion projection; activity history remains. */
  acknowledgeAttentionCompletions?: () => Promise<AttentionSnapshot | null>;
  /** Native tray snapshot subscription; resolves to a no-op unsubscriber elsewhere. */
  serveAttention?: (handler: (snapshot: AttentionSnapshot) => void) => Promise<() => void>;
  /** Native Activity menu request; resolves to a no-op unsubscriber elsewhere. */
  serveActivityOpen?: (handler: () => void) => Promise<() => void>;
  /** Native low-memory trim broadcast; resolves to a no-op unsubscriber elsewhere. */
  serveMemoryTrim?: (handler: () => void) => Promise<() => void>;
  /** Consume a native Activity request that may predate the WebView listener. */
  consumeActivityOpen?: () => Promise<boolean>;
  /** Persisted OS notification preferences and toast click navigation. */
  notifications?: DesktopNotificationBridge;
  /** Mint a one-use local CLI capability. Absent outside the native shell. */
  issueDelegationCapability?: (
    binding: DelegationCapabilityIssueInput,
  ) => Promise<IssuedDelegationCapability | null>;
  /** Controlled loopback-only SecretBundle seal/unseal bridge (ADR 0024). */
  secretBundle?: DesktopSecretBundleBridge;
}

export function createNoopWindowController(): DesktopWindowController {
  return {
    async minimize() {},
    async toggleMaximize() {},
    async close() {},
    async isMaximized() {
      return false;
    },
    async subscribeMaximized() {
      return () => {};
    },
    async startDragging() {},
  };
}

const noopWindowController = createNoopWindowController();

export function createBrowserDesktopBridge(target?: Window): DesktopBridge {
  const browserWindow = target ?? (typeof window === 'undefined' ? undefined : window);

  return {
    hasNativeShell: false,
    window: createNoopWindowController(),
    storage: {
      getItem(key) {
        return browserWindow?.localStorage.getItem(key) ?? null;
      },
      setItem(key, value) {
        browserWindow?.localStorage.setItem(key, value);
      },
      removeItem(key) {
        browserWindow?.localStorage.removeItem(key);
      },
    },
    async copyText(text) {
      const clipboard = browserWindow?.navigator.clipboard;
      if (!clipboard) throw new Error('Clipboard is unavailable');
      await clipboard.writeText(text);
    },
    openExternal(url) {
      browserWindow?.open(url, '_blank', 'noopener,noreferrer');
    },
    async openSessionWindow({ hostId, sessionId }) {
      const targetUrl = buildPopoutUrl(hostId, sessionId);
      const opened = browserWindow?.open(
        targetUrl,
        '_blank',
        'noopener,width=1120,height=780',
      );
      return Boolean(opened);
    },
    async serveActivityOpen(handler) {
      return () => {};
    },
    async consumeActivityOpen() {
      return false;
    },
    notifications: createBrowserNotificationBridge(),
    secretBundle: createUnsupportedSecretBundleBridge(),
  };
}

let activeDesktopBridge = createBrowserDesktopBridge();

export function configureDesktopBridge(bridge: DesktopBridge): void {
  activeDesktopBridge = bridge;
}

export type InvokeCommand = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface TauriWindowControllerOptions {
  resolveWindow?: () => Promise<NativeWindowHandle>;
  resolveListen?: () => Promise<WindowEventListen>;
}

async function defaultResolveWindow(): Promise<NativeWindowHandle> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const current = getCurrentWindow();
  return {
    minimize: () => current.minimize(),
    toggleMaximize: () => current.toggleMaximize(),
    close: () => current.close(),
    isMaximized: () => current.isMaximized(),
    startDragging: () => current.startDragging(),
    onResized: (handler) => current.onResized(() => handler()),
  };
}

async function defaultResolveListen(): Promise<WindowEventListen> {
  const { listen } = await import('@tauri-apps/api/event');
  return (event, handler) =>
    listen(event, (incoming) => handler({ payload: incoming.payload as never }));
}

export function createTauriWindowController(
  options?: TauriWindowControllerOptions,
): DesktopWindowController {
  const resolveWindow = options?.resolveWindow ?? defaultResolveWindow;
  const resolveListen = options?.resolveListen ?? defaultResolveListen;

  return {
    async minimize() {
      try {
        await (await resolveWindow()).minimize();
      } catch {
        // Safe no-op outside a live Tauri window.
      }
    },
    async toggleMaximize() {
      try {
        await (await resolveWindow()).toggleMaximize();
      } catch {
        // Safe no-op outside a live Tauri window.
      }
    },
    async close() {
      try {
        await (await resolveWindow()).close();
      } catch {
        // Safe no-op outside a live Tauri window.
      }
    },
    async isMaximized() {
      try {
        return await (await resolveWindow()).isMaximized();
      } catch {
        return false;
      }
    },
    async subscribeMaximized(handler) {
      let disposed = false;
      let lastValue: boolean | null = null;
      const cleanups: Array<() => void> = [];

      const emit = (next: boolean) => {
        if (disposed || lastValue === next) return;
        lastValue = next;
        handler(next);
      };

      const registerCleanup = (fn: () => void) => {
        if (disposed) {
          fn();
        } else {
          cleanups.push(fn);
        }
      };

      try {
        const listen = await resolveListen();
        const unlistenEvent = await listen<boolean>(WINDOW_MAXIMIZED_EVENT, (event) => {
          emit(Boolean(event.payload));
        });
        registerCleanup(unlistenEvent);
      } catch {
        // Ignore if native event bus is unavailable.
      }

      try {
        const current = await resolveWindow();
        const unlistenResize = await current.onResized(() => {
          void current
            .isMaximized()
            .then((next) => emit(Boolean(next)))
            .catch(() => {});
        });
        registerCleanup(unlistenResize);
      } catch {
        // Ignore if native resize listener is unavailable.
      }

      return () => {
        if (disposed) return;
        disposed = true;
        for (const cleanup of cleanups.splice(0)) {
          try {
            cleanup();
          } catch {
            // Best-effort listener teardown.
          }
        }
      };
    },
    async startDragging() {
      try {
        await (await resolveWindow()).startDragging();
      } catch {
        // Safe no-op outside a live Tauri window.
      }
    },
  };
}

export interface TauriDesktopBridgeOptions {
  window?: DesktopWindowController;
  /** Optional origin override for unit tests; defaults to `window.location.origin`. */
  origin?: string | null;
  /** Optional browser window override for fallback behavior in unit tests. */
  browserWindow?: Window;
}

export function isAllowedExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Build the native bridge from an injected `invoke` so command mapping stays
 * unit-testable without a running Tauri WebView.
 */
export function createTauriDesktopBridge(
  invoke: InvokeCommand,
  options?: TauriDesktopBridgeOptions,
): DesktopBridge {
  const currentOrigin = () =>
    options && 'origin' in options ? (options.origin ?? null) : resolveWindowOrigin();

  const secretBundle: DesktopSecretBundleBridge = {
    isSupported: () => isSecretBundleLoopbackOrigin(currentOrigin()),
    async sealUpload(input) {
      if (!isSecretBundleLoopbackOrigin(currentOrigin())) {
        return unsupportedSecretBundleOutcome();
      }
      try {
        const data = await invoke<SecretBundleSealUploadResult>(
          'secret_bundle_seal_upload',
          { input },
        );
        return { status: 'ok', data };
      } catch (cause) {
        const code = safeSecretBundleErrorCode(cause, 'secret_bundle_ipc_failed');
        if (code === 'ipc_origin_rejected') return unsupportedSecretBundleOutcome();
        return { status: 'error', code };
      }
    },
    async fetchUnseal(input) {
      if (!isSecretBundleLoopbackOrigin(currentOrigin())) {
        return unsupportedSecretBundleOutcome();
      }
      try {
        const data = await invoke<SecretBundleFetchUnsealResult>(
          'secret_bundle_fetch_unseal',
          { input: { ...input, keysOnly: input.keysOnly ?? true } },
        );
        return { status: 'ok', data };
      } catch (cause) {
        const code = safeSecretBundleErrorCode(cause, 'secret_bundle_ipc_failed');
        if (code === 'ipc_origin_rejected') return unsupportedSecretBundleOutcome();
        return { status: 'error', code };
      }
    },
  };

  const browserFallback = createBrowserDesktopBridge(options?.browserWindow);

  return {
    ...browserFallback,
    hasNativeShell: true,
    window: options?.window ?? createTauriWindowController(),
    secretBundle,
    openExternal(url) {
      const trimmed = url.trim();
      if (!isAllowedExternalUrl(trimmed)) return;
      void invoke('open_external_url', { url: trimmed }).catch(() => {
        browserFallback.openExternal(trimmed);
      });
    },
    async gatewayStatus() {
      try {
        return await invoke<GatewayStatus>('gateway_status');
      } catch {
        return null;
      }
    },
    async restartGateway() {
      try {
        return await invoke<GatewayStatus>('restart_gateway');
      } catch (cause) {
        return {
          phase: 'failed',
          message: cause instanceof Error ? cause.message : String(cause),
          logPath: '',
          baseUrl: null,
          managed: false,
          version: null,
          productVersion: null,
        };
      }
    },
    async quitApp() {
      try {
        await invoke('quit_app');
        return true;
      } catch {
        return false;
      }
    },
    async openLogsDir() {
      try {
        return await invoke<OpenLogsResult>('open_logs_dir');
      } catch (cause) {
        return {
          ok: false,
          path: null,
          error: {
            code: 'invoke_failed',
            message: cause instanceof Error ? cause.message : String(cause),
          },
        };
      }
    },
    async hideQuickCompose() {
      try {
        await invoke('hide_quick_compose');
      } catch {
        // A browser preview has no native Quick Compose window to hide.
      }
    },
    async openSessionWindow({ hostId, sessionId, title }) {
      await invoke<string>('open_session_window', {
        hostId,
        sessionId,
        title: title ?? null,
      });
      return true;
    },
    async setAttentionMuted(muted) {
      try {
        await invoke('set_attention_muted', { muted });
      } catch {
        // A browser preview has no native tray to mute.
      }
    },
    async acknowledgeAttentionCompletions() {
      try {
        return await invoke<AttentionSnapshot>('acknowledge_attention_completions');
      } catch {
        return null;
      }
    },
    async attentionSnapshot() {
      try {
        return await invoke<AttentionSnapshot>('attention_snapshot');
      } catch {
        return null;
      }
    },
    async serveAttention(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const unlisten = await listen<AttentionSnapshot>('attention', (event) => {
          handler(event.payload);
        });
        return unlisten;
      } catch {
        return () => {};
      }
    },
    async serveActivityOpen(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        return await listen('open-activity', () => handler());
      } catch {
        return () => {};
      }
    },
    async serveMemoryTrim(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        return await listen(MEMORY_TRIM_EVENT, () => handler());
      } catch {
        return () => {};
      }
    },
    async consumeActivityOpen() {
      try {
        return await invoke<boolean>('consume_activity_open');
      } catch {
        return false;
      }
    },
    notifications: createTauriNotificationBridge(invoke),
    async issueDelegationCapability(binding) {
      try {
        return await invoke<IssuedDelegationCapability>(
          'issue_delegation_capability',
          { binding },
        );
      } catch (cause) {
        // Rust returns code-only errors. Never preserve an error payload that
        // might contain the Gateway control secret or a capability path.
        const code =
          cause && typeof cause === 'object' && typeof (cause as { code?: unknown }).code === 'string'
            ? (cause as { code: string }).code
            : 'delegation_capability_unavailable';
        throw new Error(/^[a-z0-9_]{1,64}$/.test(code) ? code : 'delegation_capability_unavailable');
      }
    },
  };
}

export async function configureDesktopRuntime(): Promise<void> {
  const { invoke, isTauri } = await import('@tauri-apps/api/core');
  if (!isTauri()) return;

  configureDesktopBridge(createTauriDesktopBridge(invoke));
  void desktopBridge.serveMemoryTrim(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(MEMORY_TRIM_EVENT));
    }
  });
}

type DesktopBridgeReady = DesktopBridge & {
  window: DesktopWindowController;
  gatewayStatus: () => Promise<GatewayStatus | null>;
  restartGateway: () => Promise<GatewayStatus | null>;
  quitApp: () => Promise<boolean>;
  openLogsDir: () => Promise<OpenLogsResult | null>;
  attentionSnapshot: () => Promise<AttentionSnapshot | null>;
  setAttentionMuted: (muted: boolean) => Promise<void>;
  acknowledgeAttentionCompletions: () => Promise<AttentionSnapshot | null>;
  serveAttention: (handler: (snapshot: AttentionSnapshot) => void) => Promise<() => void>;
  serveActivityOpen: (handler: () => void) => Promise<() => void>;
  serveMemoryTrim: (handler: () => void) => Promise<() => void>;
  consumeActivityOpen: () => Promise<boolean>;
  notifications: DesktopNotificationBridge;
  issueDelegationCapability: (
    binding: DelegationCapabilityIssueInput,
  ) => Promise<IssuedDelegationCapability | null>;
  secretBundle: DesktopSecretBundleBridge;
};

const fallbackSecretBundleBridge = createUnsupportedSecretBundleBridge();

export const desktopBridge: DesktopBridgeReady = {
  get hasNativeShell() {
    return activeDesktopBridge.hasNativeShell;
  },
  window: {
    minimize: () => (activeDesktopBridge.window ?? noopWindowController).minimize(),
    toggleMaximize: () =>
      (activeDesktopBridge.window ?? noopWindowController).toggleMaximize(),
    close: () => (activeDesktopBridge.window ?? noopWindowController).close(),
    isMaximized: () => (activeDesktopBridge.window ?? noopWindowController).isMaximized(),
    subscribeMaximized: (handler) =>
      (activeDesktopBridge.window ?? noopWindowController).subscribeMaximized(handler),
    startDragging: () =>
      (activeDesktopBridge.window ?? noopWindowController).startDragging(),
  },
  storage: {
    getItem: (key) => activeDesktopBridge.storage.getItem(key),
    setItem: (key, value) => activeDesktopBridge.storage.setItem(key, value),
    removeItem: (key) => activeDesktopBridge.storage.removeItem(key),
  },
  copyText: (text) => activeDesktopBridge.copyText(text),
  openExternal: (url) => activeDesktopBridge.openExternal(url),
  gatewayStatus: () => activeDesktopBridge.gatewayStatus?.() ?? Promise.resolve(null),
  restartGateway: () => activeDesktopBridge.restartGateway?.() ?? Promise.resolve(null),
  quitApp: () => activeDesktopBridge.quitApp?.() ?? Promise.resolve(false),
  openLogsDir: () => activeDesktopBridge.openLogsDir?.() ?? Promise.resolve(null),
  hideQuickCompose: () => activeDesktopBridge.hideQuickCompose?.() ?? Promise.resolve(),
  openSessionWindow: (params) =>
    activeDesktopBridge.openSessionWindow?.(params) ?? Promise.resolve(false),
  attentionSnapshot: () =>
    activeDesktopBridge.attentionSnapshot?.() ?? Promise.resolve(null),
  setAttentionMuted: (muted) =>
    activeDesktopBridge.setAttentionMuted?.(muted) ?? Promise.resolve(),
  acknowledgeAttentionCompletions: () =>
    activeDesktopBridge.acknowledgeAttentionCompletions?.() ?? Promise.resolve(null),
  serveAttention: (handler) =>
    activeDesktopBridge.serveAttention?.(handler) ?? Promise.resolve(() => {}),
  serveActivityOpen: (handler) =>
    activeDesktopBridge.serveActivityOpen?.(handler) ?? Promise.resolve(() => {}),
  serveMemoryTrim: (handler) =>
    activeDesktopBridge.serveMemoryTrim?.(handler) ?? Promise.resolve(() => {}),
  consumeActivityOpen: () =>
    activeDesktopBridge.consumeActivityOpen?.() ?? Promise.resolve(false),
  notifications: activeDesktopBridge.notifications ?? createBrowserNotificationBridge(),
  issueDelegationCapability: (binding) =>
    activeDesktopBridge.issueDelegationCapability?.(binding) ?? Promise.resolve(null),
  secretBundle: {
    isSupported: () =>
      (activeDesktopBridge.secretBundle ?? fallbackSecretBundleBridge).isSupported(),
    sealUpload: (input) =>
      (activeDesktopBridge.secretBundle ?? fallbackSecretBundleBridge).sealUpload(input),
    fetchUnseal: (input) =>
      (activeDesktopBridge.secretBundle ?? fallbackSecretBundleBridge).fetchUnseal(input),
  },
};
