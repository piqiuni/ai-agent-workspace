import type {
  HostKind,
  ProviderCapabilityDescriptor,
  Workspace,
} from './api';
import { claudeComposerState } from './providerCapability';

export type ClaudeTerminalReadinessMode =
  | 'ready'
  | 'needs_binary'
  | 'needs_workspace'
  | 'blocked';

export type ClaudeTerminalReadinessAction = 'verify' | 'register';

export interface ClaudeTerminalReadiness {
  mode: ClaudeTerminalReadinessMode;
  /** Setup action for `needs_workspace`; null for every other mode. */
  action: ClaudeTerminalReadinessAction | null;
  headline: string;
  detail: string;
  cwd: string | null;
  /** Workspace row whose registered cwd matches this session cwd. */
  workspace: Workspace | null;
}

export interface ClaudeTerminalReadinessInput {
  descriptor: ProviderCapabilityDescriptor | null | undefined;
  hostKind: HostKind | null;
  hostId: string | null;
  sessionCwd: string | null;
  workspaces: Workspace[];
}

export interface ClaudeTranscriptDetail {
  hostId: string;
  sessionId: string;
  cwd: string | null;
}

/**
 * Only a transcript detail fetched for the selected Host+session may inform
 * readiness. An indexed session summary (which carries a cached cwd) or a
 * detail left over from the previous selection is not evidence that the
 * transcript loaded, so it must not enable a terminal.
 */
export function claudeDetailFor(
  detail: ClaudeTranscriptDetail | null,
  hostId: string | null,
  sessionId: string | null,
): ClaudeTranscriptDetail | null {
  if (!detail || !hostId || !sessionId) return null;
  return detail.hostId === hostId && detail.sessionId === sessionId ? detail : null;
}

export interface ClaudeSetupState {
  key: string;
  busy: boolean;
  error: string;
}

/** Setup spinner/error belong to the Host+session that started the write. */
export function claudeSetupFor(
  setup: ClaudeSetupState | null,
  key: string | null,
): ClaudeSetupState | null {
  if (!setup || !key) return null;
  return setup.key === key ? setup : null;
}

/**
 * Registration bookkeeping, not path authority. Mirrors the duplicate check in
 * `server/src/routes/projects.ts` so `C:\repo` and `C:/repo` find the same
 * registered row instead of attempting a second registration and looping on 409.
 */
function normalizeRegisteredPath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Lexical subset of `normalizeHostAbsolutePath` (`server/src/hostPath.ts`) for
 * absolute Host paths. `null` means the frontend cannot compare them; the UI
 * then keeps the terminal closed instead of guessing.
 */
function normalizeCanonicalPath(
  value: string,
  platform: 'posix' | 'win32' | 'unknown',
): string | null {
  const text = value.trim();
  if (!text) return null;
  if (/^\\\\[?.]\\/.test(text) || /^\/\/[?.]\//.test(text)) return null;
  if (platform === 'posix') {
    if (!text.startsWith('/') || text.startsWith('//')) return null;
    if (text === '/dev' || text.startsWith('/dev/')) return null;
    const segments = text.slice(1).split(/\/+/).filter((segment) => segment && segment !== '.');
    if (
      segments.some(
        (segment) => segment === '..' || segment.includes('\\') || segment.includes(':'),
      )
    ) {
      return null;
    }
    return `/${segments.join('/')}`;
  }
  if (platform === 'win32') {
    const drive = /^([A-Za-z]):[\\/]/.exec(text);
    if (drive) {
      const letter = (drive[1] ?? "").toUpperCase();
      if (!letter) return null;
      const segments = text
        .slice(2)
        .split(/[\\/]+/)
        .filter((segment) => segment && segment !== '.');
      if (segments.some((segment) => segment === '..' || segment.includes(':'))) return null;
      return segments.length === 0 ? `${letter}:\\` : `${letter}:\\${segments.join('\\')}`;
    }
    if (!/^(?:\\\\|\/\/)/.test(text)) return null;
    const segments = text.split(/[\\/]+/).filter((segment) => segment && segment !== '.');
    if (segments.length < 2) return null;
    if (segments.some((segment) => segment === '..' || segment.includes(':'))) return null;
    return `\\\\${segments.join('\\')}`;
  }
  return null;
}

/**
 * Authorization hint only: mirrors `sameHostPath()` over a persisted verified
 * `PathMapping.hostRoot`. `Workspace.cwd` is deliberately not used here — a
 * registered alias can differ from the Host's canonical root. The backend still
 * re-resolves the Workspace and real path before a PTY exists, so a match here
 * never grants authority.
 */
function sameCanonicalPath(
  left: string,
  right: string,
  mapping: Workspace['verification'],
): boolean {
  if (!mapping || mapping.state !== 'verified' || !mapping.hostRoot) return false;
  if (mapping.platform === 'unknown' || mapping.caseSensitivity === 'unknown') return false;
  const a = normalizeCanonicalPath(left, mapping.platform);
  const b = normalizeCanonicalPath(right, mapping.platform);
  if (!a || !b) return false;
  return mapping.caseSensitivity === 'insensitive'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function authorizedWorkspaceFor(
  inputs: ClaudeTerminalReadinessInput,
  cwd: string,
): Workspace | null {
  if (!inputs.hostId) return null;
  return (
    inputs.workspaces.find(
      (workspace) =>
        workspace.hostId === inputs.hostId
        && sameCanonicalPath(workspace.verification?.hostRoot ?? '', cwd, workspace.verification),
    ) ?? null
  );
}

function registeredWorkspaceFor(
  inputs: ClaudeTerminalReadinessInput,
  cwd: string,
): Workspace | null {
  if (!inputs.hostId) return null;
  const target = normalizeRegisteredPath(cwd);
  return (
    inputs.workspaces.find(
      (workspace) =>
        workspace.hostId === inputs.hostId
        && normalizeRegisteredPath(workspace.cwd) === target,
    ) ?? null
  );
}

/**
 * Describe what a user must do before an existing local Claude session can be
 * continued in its native PTY. Registration matching and authorization hints
 * are resolved separately; only the persisted canonical `hostRoot` may report
 * `ready`, and setup actions never widen an existing Workspace.
 */
export function claudeTerminalReadiness(
  inputs: ClaudeTerminalReadinessInput,
): ClaudeTerminalReadiness {
  const base = claudeComposerState(inputs.descriptor);
  if (!inputs.descriptor || inputs.descriptor.availability !== 'available') {
    return {
      mode: 'blocked',
      action: null,
      headline: base.headline,
      detail: base.detail,
      cwd: inputs.sessionCwd ?? null,
      workspace: null,
    };
  }
  if (inputs.hostKind !== 'local') {
    return {
      mode: 'blocked',
      action: null,
      headline: base.headline,
      detail:
        inputs.hostKind === 'ssh'
          ? 'Claude Code terminal input is currently available only on the Gateway Local Host; SSH Claude terminals have no verified PTY contract.'
          : base.detail,
      cwd: inputs.sessionCwd ?? null,
      workspace: null,
    };
  }
  if (inputs.descriptor.capabilities.terminal !== 'supported') {
    return {
      mode: 'needs_binary',
      action: null,
      headline: 'Claude CLI path is not configured',
      detail:
        'Set the Claude CLI path for this Local Host to enable its native terminal. Claude Code handles /, @ and approvals itself.',
      cwd: inputs.sessionCwd ?? null,
      workspace: null,
    };
  }
  const cwd = inputs.sessionCwd?.trim() ?? '';
  if (!cwd) {
    return {
      mode: 'blocked',
      action: null,
      headline: 'Claude session has no workspace directory',
      detail:
        'The session transcript does not report a working directory, so the terminal cannot be scoped to a verified Workspace.',
      cwd: null,
      workspace: null,
    };
  }
  const authorized = authorizedWorkspaceFor(inputs, cwd);
  if (authorized) {
    return {
      mode: 'ready',
      action: null,
      headline: base.headline,
      detail: base.detail,
      cwd,
      workspace: authorized,
    };
  }
  const registered = registeredWorkspaceFor(inputs, cwd);
  if (registered) {
    const mapping = registered.verification;
    if (mapping?.state === 'verified' && mapping.hostRoot) {
      const comparable =
        mapping.platform !== 'unknown' && mapping.caseSensitivity !== 'unknown';
      // Verified, but its canonical root is not this session directory. The
      // backend compares canonical roots, so re-verifying this row cannot
      // authorize this cwd; do not offer a registration loop.
      return {
        mode: 'blocked',
        action: null,
        headline: 'Claude session path is not the verified root',
        detail: comparable
          ? `This Host verified ${mapping.hostRoot}, which does not match the session directory ${cwd}. Open Claude from the verified root or register that exact directory.`
          : 'The persisted verification for this Workspace has no usable Host path semantics, so the terminal cannot be scoped. Re-verify the Workspace in Projects.',
        cwd,
        workspace: registered,
      };
    }
    return {
      mode: 'needs_workspace',
      action: 'verify',
      headline: 'Claude Workspace is not verified',
      detail: `Verify ${cwd} on this Host before opening the Claude terminal. The Hub does not widen an existing Workspace.`,
      cwd,
      workspace: registered,
    };
  }
  return {
    mode: 'needs_workspace',
    action: 'register',
    headline: 'Claude Workspace is not registered',
    detail: `Register and verify ${cwd} on this Host before opening the Claude terminal.`,
    cwd,
    workspace: null,
  };
}
