import type { ProviderProbe } from './api';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';

export type CodexReadinessTone = 'ok' | 'warn' | 'error' | 'muted';

export interface CodexReadinessView {
  tone: CodexReadinessTone;
  blocked: boolean;
  label: string;
  detail: string;
}

export interface CodexReadinessOptions {
  loading: boolean;
  error: string;
  probeable: boolean;
  hostName: string;
  codexBin: string;
  /** Host the current probe applies to. */
  requestedHostId?: string | null;
  /** Host whose probe result or error has settled. */
  settledHostId?: string | null;
  /** Optional localization for actionable Provider failure copy. */
  translate?: Translator['t'];
}

/**
 * The adapter resolves an empty SSH `codexBin` on the remote Host, so the
 * Gateway default path would name the wrong machine.
 */
export function codexCliPathLabel(
  codexBin: string | null | undefined,
  hostKind: string | null | undefined,
): string {
  const configured = (codexBin ?? '').trim();
  if (configured) return `Path ${configured}`;
  if (hostKind === 'ssh') return 'Path Host default CLI';
  return 'Path Gateway default';
}

/**
 * Project a bounded Provider probe into a New-session readiness row. A passing
 * `codex login status` is only a CLI login-state check; it never proves model
 * access or network reachability. Only a definitively missing CLI blocks
 * creation: the CLI may authenticate through an API key or environment that
 * `login status` does not report, and the Host still validates the real start.
 */
export function codexReadinessView(
  probe: ProviderProbe | null,
  options: CodexReadinessOptions,
): CodexReadinessView {
  if (!options.probeable) {
    return {
      tone: 'muted',
      blocked: false,
      label: 'Login check unavailable',
      detail: 'The Codex CLI login state is checked only for local and SSH hosts.',
    };
  }
  // The passive probe effect starts after the first paint. A Host change also
  // leaves the previous result settled for another render. Treat both as
  // loading so a missing CLI can never be bypassed by that transient frame.
  const probePending =
    options.probeable &&
    options.requestedHostId != null &&
    options.requestedHostId !== options.settledHostId;
  if (options.loading || probePending) {
    return {
      tone: 'muted',
      blocked: true,
      label: 'Checking Codex CLI...',
      detail: `Waiting for ${options.hostName} to report its Codex CLI login state.`,
    };
  }
  if (options.error) {
    return {
      tone: 'warn',
      blocked: false,
      label: 'Readiness check failed',
      detail: `Could not check the Codex CLI on ${options.hostName}: ${options.error}. A session can still be created; run the check again if it fails to start.`,
    };
  }
  if (!probe) {
    return {
      tone: 'warn',
      blocked: false,
      label: 'Codex CLI not checked',
      detail: `No Codex CLI result has been reported for ${options.hostName}. The Host still validates the CLI when a session starts.`,
    };
  }
  if (probe.availability === 'missing') {
    const configured = options.codexBin.trim();
    if (probe.errorKind === 'cli-not-executable') {
      return {
        tone: 'error',
        blocked: true,
        label: 'Codex CLI is not executable',
        detail: configured
          ? `The configured Codex CLI (${configured}) cannot be executed on ${options.hostName}. Check its permissions or set another binary path in Host settings.`
          : `The Codex CLI on ${options.hostName} exists but cannot be executed. Check its permissions or set an explicit binary path in Host settings.`,
      };
    }
    return {
      tone: 'error',
      blocked: true,
      label: 'Codex CLI not installed',
      detail: configured
        ? `The Codex CLI was not found at the configured path (${configured}) on ${options.hostName}. Install the CLI or correct the binary path in Host settings, then check again.`
        : `The Codex CLI was not found on ${options.hostName}. Install the CLI or set an explicit binary path in Host settings, then check again.`,
    };
  }
  if (probe.availability === 'unsupported') {
    return {
      tone: 'warn',
      blocked: false,
      label: 'Codex CLI cannot be verified',
      detail: `Provider probing is not supported on ${options.hostName}.`,
    };
  }
  if (probe.availability !== 'available') {
    if (probe.errorKind === 'auth-required') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessAuthRequired')
          : 'SSH login required',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessAuthRequiredDetail', {
              host: options.hostName,
            })
          : `SSH authentication failed for ${options.hostName}. Check the SSH key, username, and Host settings, then check again.`,
      };
    }
    if (probe.errorKind === 'host-key') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessHostKey')
          : 'SSH host key not verified',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessHostKeyDetail', {
              host: options.hostName,
            })
          : `The SSH host key for ${options.hostName} is unknown or changed. Verify it and update known_hosts, then check again.`,
      };
    }
    if (probe.errorKind === 'unreachable') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessUnreachable')
          : 'Host unreachable',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessUnreachableDetail', {
              host: options.hostName,
            })
          : `The Gateway could not reach ${options.hostName}. Check the address, port, and network, then check again.`,
      };
    }
    if (probe.errorKind === 'timeout') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessTimeout')
          : 'CLI check timed out',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessTimeoutDetail', {
              host: options.hostName,
            })
          : `The Codex CLI check on ${options.hostName} timed out. Check Host load and the network, then check again.`,
      };
    }
    if (probe.errorKind === 'internal' || probe.errorKind === 'transport') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessInternal')
          : 'Codex CLI check failed',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessInternalDetail', {
              host: options.hostName,
            })
          : `The Gateway could not start the SSH probe for ${options.hostName}. Check the Gateway SSH client, then check again.`,
      };
    }
    if (probe.errorKind === 'failed') {
      return {
        tone: 'warn',
        blocked: false,
        label: options.translate
          ? options.translate('dialog.newSession.codexReadinessFailed')
          : 'Codex CLI check failed',
        detail: options.translate
          ? options.translate('dialog.newSession.codexReadinessFailedDetail', {
              host: options.hostName,
            })
          : `The CLI check on ${options.hostName} failed. Check the Host and try again.`,
      };
    }
    return {
      tone: 'warn',
      blocked: false,
      label: 'Codex CLI state unknown',
      detail: `The Codex CLI check on ${options.hostName} did not complete. Check again or inspect the Host.`,
    };
  }

  const cli = probe.version ? `Codex CLI ${probe.version}` : 'Codex CLI';
  if (probe.loginStatus === 'authenticated') {
    return {
      tone: 'ok',
      blocked: false,
      label: `${cli} · signed in`,
      detail:
        'Login state only: model access and network reachability are checked when a session sends a request.',
    };
  }
  if (probe.loginStatus === 'unauthenticated') {
    return {
      tone: 'warn',
      blocked: false,
      label: 'Codex CLI not signed in',
      detail: `The CLI reports no login on ${options.hostName}. Run \`codex login\` or configure an API key; a session can still be attempted.`,
    };
  }
  return {
    tone: 'warn',
    blocked: false,
    label: 'Login state unknown',
    detail: `Run \`codex login status\` on ${options.hostName} to confirm the login state. A session can still be attempted.`,
  };
}
