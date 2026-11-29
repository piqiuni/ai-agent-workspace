export const SSH_AUTH_FAILURE_MESSAGE = "ssh authentication failed";

/**
 * Classify only stable OpenSSH authentication failures. The caller retains
 * bounded stderr solely to call this function and never stores or surfaces it.
 */
export function classifySshStderr(text: string): string | null {
  if (
    /Permission denied \((?:publickey|password|keyboard-interactive|gssapi|hostbased)[^)]*\)/i.test(
      text,
    ) ||
    /Permission denied, please try again/i.test(text) ||
    /Too many authentication failures/i.test(text) ||
    /No more authentication methods to try/i.test(text) ||
    /Authentication failed/i.test(text)
  ) {
    return SSH_AUTH_FAILURE_MESSAGE;
  }
  return null;
}
