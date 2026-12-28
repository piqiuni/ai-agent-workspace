export function isNativeSlashCommandCandidate(value: string): boolean {
  return /^\s*\/[a-z][a-z0-9_-]*(?=\s|$)/i.test(value);
}

/**
 * Matches an in-place `/btw [question]` side-chat command. Returns the trimmed
 * initial question string (empty string if user typed bare `/btw`), or `null`
 * when the draft is not a `/btw` invocation.
 */
export function parseBtwSlashCommand(draft: string): string | null {
  const match = /^\s*\/btw(?:\s+([\s\S]*))?$/i.exec(draft);
  if (!match) return null;
  return (match[1] ?? '').trim();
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
