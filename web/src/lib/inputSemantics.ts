export function isNativeSlashCommandCandidate(value: string): boolean {
  return /^\s*\/[a-z][a-z0-9_-]*(?=\s|$)/i.test(value);
}
