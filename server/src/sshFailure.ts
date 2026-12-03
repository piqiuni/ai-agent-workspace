export type SshFailureKind = "auth-required" | "host-key";

export const SSH_AUTH_FAILURE_MESSAGE = "ssh authentication failed";
export const SSH_HOST_KEY_FAILURE_MESSAGE = "ssh host key verification failed";

/**
 * Callers may retain a bounded stderr tail in memory, but this module owns the
 * final bound and never returns or persists the input. ANSI escapes are removed
 * before matching so colorized OpenSSH diagnostics still classify.
 */
export const SSH_DIAGNOSTIC_MAX_CHARS = 8 * 1024;

const ANSI_ESCAPE = /\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const HOST_KEY_FAILURE =
  /host key verification failed|remote host identification has changed|host key for [^\r\n]+ has changed|no [a-z0-9-]+ host key is known for/i;

const AUTH_FAILURES = [
  /Permission denied \((?:publickey|password|keyboard-interactive|gssapi|hostbased)[^)]*\)/i,
  /Permission denied, please try again/i,
  /Too many authentication failures/i,
  /No more authentication methods to try/i,
  /Authentication failed/i,
];

function boundedSshDiagnostic(text: string | null | undefined): string {
  if (!text) return "";
  return String(text).slice(-SSH_DIAGNOSTIC_MAX_CHARS).replace(ANSI_ESCAPE, "");
}

/**
 * Classify only stable OpenSSH failure evidence. Host-key failures take
 * precedence over authentication text because OpenSSH can print both.
 */
export function classifySshFailure(
  text: string | null | undefined,
): SshFailureKind | null {
  const diagnostic = boundedSshDiagnostic(text);
  if (!diagnostic) return null;
  if (HOST_KEY_FAILURE.test(diagnostic)) return "host-key";
  for (const pattern of AUTH_FAILURES) {
    if (pattern.test(diagnostic)) return "auth-required";
  }
  return null;
}

/** Fixed, sanitized public message for a classified SSH failure. */
export function sshFailureMessage(kind: SshFailureKind): string {
  return kind === "host-key" ? SSH_HOST_KEY_FAILURE_MESSAGE : SSH_AUTH_FAILURE_MESSAGE;
}

/**
 * The caller retains bounded stderr solely to call this function and never
 * stores or surfaces the raw text.
 */
export function classifySshStderr(text: string): string | null {
  const kind = classifySshFailure(text);
  return kind ? sshFailureMessage(kind) : null;
}
