/** Classifies PM load failures: a missing project/definition is onboarding, not an error. */
export function isMissingProjectError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const { status, message, code } = cause as { status?: unknown; message?: unknown; code?: unknown };
  if (status === 404) return true;
  const text = `${typeof code === 'string' ? code : ''} ${typeof message === 'string' ? message : ''}`;
  return /not[ _-]?found|missing[ _-]?definition|no project definition|项目不存在|未找到/i.test(text);
}
