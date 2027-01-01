import { RpcError } from "./rpc/transport.js";

export type ProbeKind =
  | "disabled"
  | "auth-required"
  | "host-key"
  | "unreachable"
  | "timeout"
  | "cli-missing"
  | "protocol-error"
  | "internal";

/** A failure kind a HostConnection can own; disabled is a routing state. */
export type HostErrorKind = Exclude<ProbeKind, "disabled">;

export interface ProbeFailure {
  kind: ProbeKind;
  detail: string;
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

/**
 * Map a failed connection probe onto a stable, non-sensitive kind.
 *
 * `detail` is a fixed sentence per kind: provider and transport errors can
 * carry server-side executable paths, SSH key locations, or raw stderr, and
 * those must not reach browser clients. The raw message is only inspected and
 * never returned.
 *
 * SSH failures are classified from a bounded stderr tail before a transport
 * reports its exit code. Host-key failures get their own kind; network, DNS,
 * refused and timeout failures stay `unreachable`/`timeout`.
 */
export function classifyProbeFailure(error: unknown, status: string): ProbeFailure {
  if (
    error
    && typeof error === "object"
    && (error as { hostErrorKind?: unknown }).hostErrorKind === "protocol-error"
  ) {
    return { kind: "protocol-error", detail: "provider rejected the connection" };
  }
  const message = messageOf(error);
  if (
    /host key verification failed|remote host identification has changed|host key for [^\r\n]+ has changed|no [a-z0-9-]+ host key is known for/i.test(
      message,
    )
  ) {
    return { kind: "host-key", detail: "SSH host key verification failed; verify the host key before reconnecting" };
  }
  if (
    status === "auth-required" ||
    /login required|unauthori[sz]ed|authentication failed|permission denied \((?:publickey|password|keyboard-interactive|gssapi|hostbased)|permission denied, please try again/i.test(
      message,
    )
  ) {
    return { kind: "auth-required", detail: "provider or SSH authentication required" };
  }
  if (/timed? ?out|did not become ready/i.test(message)) {
    return { kind: "timeout", detail: "host did not respond before the deadline" };
  }
  // A missing `ssh` executable is a Gateway-side launch failure, not a missing
  // Codex CLI on the Host. Node reports it as `spawn ssh ENOENT`.
  if (/\bspawn (?:[^\s]*[\\/])?ssh(?:\.exe)? ENOENT/i.test(message)) {
    return { kind: "internal", detail: "probe failed" };
  }
  if (
    /(?:exited (?:with )?\(?code[= ]127)|ENOENT|command not found|Codex CLI not found/i.test(
      message,
    )
  ) {
    return { kind: "cli-missing", detail: "codex CLI was not found on the host" };
  }
  if (error instanceof RpcError && error.code !== null) {
    return { kind: "protocol-error", detail: "provider rejected the connection" };
  }
  if (
    /cannot open|closed before open|not reachable|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|getaddrinfo|is offline|is not connected|connection closed|transport closed|websocket error|connection refused|connection reset|no route to host|network is unreachable|could not resolve hostname|name or service not known|exited (?:with )?\(?code[= ]255/i.test(
      message,
    )
  ) {
    return { kind: "unreachable", detail: "host could not be reached" };
  }
  return { kind: "internal", detail: "probe failed" };
}

/** Same classification for state owned by a real HostConnection. */
export function classifyHostError(error: unknown, status: string): HostErrorKind {
  const { kind } = classifyProbeFailure(error, status);
  return kind === "disabled" ? "internal" : kind;
}

/**
 * Replace absolute filesystem paths in host-facing error text. Host listings
 * surface the last connection error, and those messages can mention a CLI or
 * CODEX_HOME path that belongs to the Gateway configuration.
 */
export function redactAbsolutePaths(message: string | null): string | null {
  if (!message) return message;
  return message
    .replace(/(?<![\w])[A-Za-z]:[\\/][^\s"']*/g, "<path>")
    .replace(/(^|[\s"'(=])(\/(?:[\w.-]+\/)+[\w.-]+)/g, "$1<path>");
}
