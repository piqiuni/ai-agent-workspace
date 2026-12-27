import type {
  CapabilitySupport,
  NativeInputChannel,
  ProviderAvailability,
  ProviderCapability,
  ProviderCapabilityDescriptor,
} from './api';
import type { Translator } from '../i18n/store';
import { nativeDraftSyntax } from './inputSemantics';

export type CapabilityTone = 'ok' | 'warn' | 'muted';
export type NativeInputMode = 'passthrough' | 'blocked';
export type MentionInputMode = 'passthrough' | 'picker';

const CAPABILITY_NAMES: Partial<Record<ProviderCapability, string>> = {
  send: 'Send',
  interrupt: 'Interrupt',
  slash: 'Composer /',
  mention: 'Composer @',
  imageInput: 'Image input',
};

const COMPOSER_CAPABILITIES: ProviderCapability[] = [
  'send',
  'interrupt',
  'slash',
  'mention',
];

export function capabilityLabel(
  support: CapabilitySupport,
  t?: Translator['t'],
): string {
  if (t) {
    if (support === 'supported') return t('composer.capability.supported');
    if (support === 'unsupported') return t('composer.capability.unsupported');
    return t('composer.capability.unknown');
  }
  if (support === 'supported') return 'Supported';
  if (support === 'unsupported') return 'Not supported';
  return 'Unknown';
}

export function capabilityTone(support: CapabilitySupport): CapabilityTone {
  if (support === 'supported') return 'ok';
  if (support === 'unknown') return 'muted';
  return 'warn';
}

export function availabilityLabel(availability: ProviderAvailability): string {
  if (availability === 'available') return 'Available';
  if (availability === 'missing') return 'Not installed';
  if (availability === 'unsupported') return 'Not supported';
  return 'Unknown';
}

/**
 * A failed or missing descriptor is not evidence of support. Providers that did
 * not declare a capability are reported as `unknown` instead of being guessed.
 */
export function capabilitySupport(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  capability: ProviderCapability,
): CapabilitySupport {
  return descriptor?.capabilities?.[capability] ?? 'unknown';
}

export interface CapabilityStatusRow {
  capability: ProviderCapability;
  name: string;
  support: CapabilitySupport;
  label: string;
  tone: CapabilityTone;
}

export function capabilityStatusRow(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  capability: ProviderCapability,
): CapabilityStatusRow {
  const support = capabilitySupport(descriptor, capability);
  return {
    capability,
    name: CAPABILITY_NAMES[capability] ?? capability,
    support,
    label: capabilityLabel(support),
    tone: capabilityTone(support),
  };
}

/**
 * Composer status chips. Only capabilities the Provider did not declare as
 * supported are shown, so `unknown` and `unsupported` are never hidden behind a
 * uniform control. Without a descriptor there is nothing provider-specific to
 * show.
 */
export function composerCapabilityRows(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): CapabilityStatusRow[] {
  if (!descriptor) return [];
  return COMPOSER_CAPABILITIES
    .map((capability) => capabilityStatusRow(descriptor, capability))
    .filter((row) => row.support !== 'supported');
}

const NATIVE_INPUT_LABELS: Record<NativeInputChannel, string> = {
  'native-pty': 'Native terminal',
  'native-transcript': 'Transcript only',
  unsupported: 'Not supported',
  unknown: 'Unknown',
};

/**
 * The Provider's own `/` or `@` syntax lives outside the structured Composer.
 * This is read from the additive descriptor field and never inferred from
 * `capabilities`, which only covers the workbench input path.
 */
export function nativeInputChannel(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  capability: 'slash' | 'mention',
): NativeInputChannel {
  return descriptor?.nativeInput?.[capability] ?? 'unknown';
}

export function nativeInputLabel(
  channel: NativeInputChannel,
  t?: Translator['t'],
): string {
  if (t) {
    if (channel === 'native-pty') return t('composer.native.pty');
    if (channel === 'native-transcript') return t('composer.native.transcript');
    if (channel === 'unsupported') return t('composer.native.unsupported');
    return t('composer.native.unknown');
  }
  return NATIVE_INPUT_LABELS[channel];
}

export interface ProviderInputEvidence {
  /** Whether the structured Composer can interpret each Provider command. */
  composer: {
    slash: CapabilitySupport;
    mention: CapabilitySupport;
  };
  /** Where the Provider's own CLI syntax can actually run. */
  native: {
    slash: NativeInputChannel;
    mention: NativeInputChannel;
  };
}

export function providerInputEvidence(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): ProviderInputEvidence {
  return {
    composer: {
      slash: capabilitySupport(descriptor, 'slash'),
      mention: capabilitySupport(descriptor, 'mention'),
    },
    native: {
      slash: nativeInputChannel(descriptor, 'slash'),
      mention: nativeInputChannel(descriptor, 'mention'),
    },
  };
}

export type NativeHandoffBlocker =
  | 'native-transcript'
  | 'unsupported'
  | 'unknown';

export interface NativeTerminalHandoff {
  visible: boolean;
  actionAvailable: boolean;
  syntax: { slash: boolean; mention: boolean };
  /** Missing required native-terminal evidence, or null when ready. */
  blocker: NativeHandoffBlocker | null;
}

/**
 * A structured Composer sends text verbatim, so a CLI-shaped draft is not a
 * command there. Offer a terminal only when the descriptor proves that the
 * Provider owns that syntax in a native PTY. Unknown evidence never opens a
 * button and never turns into a "supported" claim.
 */
export function nativeTerminalHandoff(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  draft: string,
): NativeTerminalHandoff {
  const syntax = nativeDraftSyntax(draft);
  const evidence = providerInputEvidence(descriptor);
  const isStructuredComposer = Boolean(
    descriptor &&
      descriptor.capabilities.send === 'supported' &&
      descriptor.adapterMode !== 'pty-opaque',
  );
  const slashNeedsNative = syntax.slash && evidence.composer.slash !== 'supported';
  // Structured composers resolve `@` workspace and conversation mentions
  // natively; keep the blocking terminal handoff only for unsupported `/slash`
  // commands or `pty-opaque` / missing-descriptor sessions.
  const mentionNeedsNative =
    !isStructuredComposer &&
    syntax.mention &&
    evidence.composer.mention !== 'supported';
  const visible = slashNeedsNative || mentionNeedsNative;
  if (!visible) {
    return { visible: false, actionAvailable: false, syntax, blocker: null };
  }

  const required: NativeInputChannel[] = [];
  if (slashNeedsNative) required.push(evidence.native.slash);
  if (mentionNeedsNative) required.push(evidence.native.mention);
  const blocker =
    required.find((channel) => channel !== 'native-pty') ?? null;
  return {
    visible: true,
    actionAvailable: blocker === null,
    syntax,
    blocker:
      blocker === 'native-transcript' ||
      blocker === 'unsupported' ||
      blocker === 'unknown'
        ? blocker
        : null,
  };
}

export const SSH_CODEX_TERMINAL_NOTICE =
  'Codex runs on the Gateway. Its terminal and @ file suggestions use Gateway-local files, and selected file contents may be sent to the remote session.';

/**
 * The Codex SSH TUI is a Gateway process attached to the remote app-server.
 * The notice is required before the panel can claim native `@` support.
 */
export function sshCodexTerminalNotice(
  hostKind: string | null | undefined,
  provider: string | null | undefined,
  t?: Translator['t'],
): string | null {
  if (hostKind !== 'ssh' || provider !== 'codex') return null;
  return t ? t('composer.notice.sshCodex') : SSH_CODEX_TERMINAL_NOTICE;
}

/**
 * Native slash stays the Provider's syntax. Only an explicit `unsupported`
 * claim lets the workbench intercept a slash-shaped draft; `supported` and
 * `unknown` channels are passed through untouched. A missing descriptor keeps
 * the conservative guard because there is no Provider evidence at all.
 */
export function nativeSlashMode(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): NativeInputMode {
  if (!descriptor) return 'blocked';
  return descriptor.capabilities.slash === 'unsupported' ? 'blocked' : 'passthrough';
}

export function nativeSlashBlockReason(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  t?: Translator['t'],
): string | null {
  if (nativeSlashMode(descriptor) !== 'blocked') return null;
  const native = nativeInputChannel(descriptor, 'slash');
  if (native === 'native-pty') {
    return t
      ? t('composer.block.slashTerminal')
      : 'Native slash commands run in the Provider terminal, not in this composer.';
  }
  if (native === 'native-transcript') {
    return t
      ? t('composer.block.slashTranscript')
      : 'Native slash commands only appear in the Provider transcript; this composer cannot run them.';
  }
  if (descriptor) {
    return t
      ? t('composer.block.slashUnavailable')
      : 'Native slash commands are not available in this composer.';
  }
  return t
    ? t('composer.block.slashNoMetadata')
    : 'Provider capability metadata is unavailable, so native slash commands cannot be verified here.';
}

/**
 * The workspace file picker is a workbench feature, not the Provider's mention
 * parser. It may only take over `@` when the Provider explicitly has no native
 * mention channel; otherwise `@` belongs to the CLI and stays untouched. A
 * missing descriptor is not evidence, so the picker also stays closed rather
 * than capturing input the Provider may parse itself.
 */
export function composerMentionMode(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): MentionInputMode {
  if (!descriptor) return 'passthrough';
  return descriptor.capabilities.mention === 'unsupported' ? 'picker' : 'passthrough';
}

/** Legacy behavior is kept when capability metadata could not be loaded. */
export function composerSendAllowed(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): boolean {
  return !descriptor || descriptor.capabilities.send === 'supported';
}

export function composerSendBlockReason(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  t?: Translator['t'],
): string | null {
  if (composerSendAllowed(descriptor)) return null;
  if (descriptor?.capabilities.send === 'unsupported') {
    return t
      ? t('composer.block.sendUnsupported')
      : 'This Provider does not support sending from the workbench.';
  }
  return t
    ? t('composer.block.sendUnknown')
    : 'Sending stays unavailable until this Provider reports send support.';
}

export function composerInterruptAllowed(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): boolean {
  return !descriptor || descriptor.capabilities.interrupt === 'supported';
}

export function composerImageInputAllowed(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): boolean {
  return capabilitySupport(descriptor, 'imageInput') === 'supported';
}

export function composerImageInputBlockReason(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  t?: Translator['t'],
): string | null {
  if (composerImageInputAllowed(descriptor)) return null;
  if (!descriptor) {
    return t
      ? t('composer.block.imagesNoMetadata')
      : 'Provider capability metadata is unavailable, so image attachments are disabled.';
  }
  if (descriptor.capabilities.imageInput === 'unknown') {
    return t
      ? t('composer.block.imagesUnknown')
      : 'Image input support is not verified for this session, so attachments are disabled.';
  }
  return t
    ? t('composer.block.imagesProviderUnsupported')
    : 'Image input is unavailable for this Provider or session mode.';
}

export interface BoundCapabilityDescriptor {
  hostId: string;
  descriptor: ProviderCapabilityDescriptor | null;
}

/**
 * Capability reads are Host-scoped. A descriptor kept from the previously
 * selected Host must not be rendered against the new one, even for the single
 * render before the next request resolves. `undefined` means "not loaded for
 * this Host"; `null` means the read failed for this Host.
 */
export function capabilityBoundToHost(
  bound: BoundCapabilityDescriptor | null | undefined,
  hostId: string | null,
): ProviderCapabilityDescriptor | null | undefined {
  if (!bound || !hostId || bound.hostId !== hostId) return undefined;
  return bound.descriptor;
}

export type ClaudeComposerMode = 'terminal' | 'blocked';

export interface ClaudeComposerState {
  mode: ClaudeComposerMode;
  headline: string;
  detail: string;
}

/**
 * Claude Code owns `/`, `@` and approvals inside its own terminal. The
 * workbench has no structured Claude send path, so this notice may only point
 * at a verified terminal. A missing descriptor, an unavailable adapter, an
 * unknown terminal capability or an SSH Host all stay closed.
 */
export function claudeComposerState(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): ClaudeComposerState {
  if (!descriptor) {
    return {
      mode: 'blocked',
      headline: 'Claude Code input is unavailable',
      detail:
        'Provider capability metadata could not be loaded, so neither a terminal nor structured sending can be verified.',
    };
  }
  if (descriptor.availability !== 'available') {
    return {
      mode: 'blocked',
      headline: 'Claude Code input is unavailable',
      detail: `This Host reports Claude Code as ${availabilityLabel(descriptor.availability).toLowerCase()}.`,
    };
  }
  if (descriptor.capabilities.terminal === 'supported') {
    return {
      mode: 'terminal',
      headline: 'Claude Code runs in its native terminal',
      detail:
        'Type in the Claude terminal. Claude handles /, @ and approval prompts itself. Input is written as raw terminal bytes; an acknowledgement means the bytes reached the terminal, not that a turn completed. The chat composer does not send structured prompts.',
    };
  }
  return {
    mode: 'blocked',
    headline: 'Claude Code has no verified terminal on this Host',
    detail:
      descriptor.capabilities.terminal === 'unknown'
        ? 'Terminal support is unknown for this Host, so structured sending and terminal input stay disabled until it is verified.'
        : 'This Host does not report terminal support (for example, an SSH Claude Host). Structured sending is not available.',
  };
}
