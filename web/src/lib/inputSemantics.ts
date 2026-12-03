export function isNativeSlashCommandCandidate(value: string): boolean {
  return /^\s*\/[a-z][a-z0-9_-]*(?=\s|$)/i.test(value);
}

/**
 * CLI mention syntax is not the workbench's structured `@conversation` chip.
 * Only inspect the text the user typed; citation chips live in separate state.
 */
export function isNativeMentionCandidate(value: string): boolean {
  return /(?:^|\s)@[^\s@]/.test(value);
}

export interface NativeDraftSyntax {
  slash: boolean;
  mention: boolean;
}

export function nativeDraftSyntax(value: string): NativeDraftSyntax {
  return {
    slash: isNativeSlashCommandCandidate(value),
    mention: isNativeMentionCandidate(value),
  };
}
