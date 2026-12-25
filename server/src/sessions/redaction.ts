import { classifyIpAddress } from "../modelGateway/urlPolicy.js";
import { redactAbsolutePaths } from "../probe.js";

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_CREDENTIALS_RE =
  /((?:https?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|token|auth|authorization|key|secret|password|passwd|cookie|session|sig|signature)=)[^&#\s"'<>)]+/gi;
const BEARER_AUTH_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const SVM_TOKEN_RE = /\bsvm_[A-Za-z0-9_-]{8,}/g;
const PREFIXED_SECRET_RE = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g;
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9_]{16,}/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const GITLAB_TOKEN_RE = /\bglpat-[A-Za-z0-9_-]{10,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[A-Za-z0-9_-]{20,}/g;
const COOKIE_HEADER_RE = /\b((?:Set-)?Cookie)\s*:\s*(?!\[REDACTED)[^\r\n"'}]+/gi;
const SECRET_KV_RE =
  /(\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|authorization|token|password|passwd|secret|cookie|session[_-]?(?:id|key|token|cookie))["']?\s*[:=]\s*["']?)(?!\[REDACTED|Bearer\s+\[REDACTED|Basic\s+\[REDACTED)([^\s"'&,;)}]{6,})/gi;
const SESSION_EQ_RE =
  /(\bsession\s*=\s*["']?)(?!\[REDACTED)([^\s"'&,;)}]{4,})/gi;
const IPV4_LITERAL_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
const WIN_HOME_RE =
  /[A-Za-z]:\\Users\\[^\\/:*?"<>|\r\n\s'"`),;]+(?: [A-Z][^\\/:*?"<>|\r\n\s'"`),;]+)?(?=[\\/])|[A-Za-z]:\\Users\\[^\\/:*?"<>|\r\n\s'"`),;]+/g;
const WIN_HOME_SLASH_RE =
  /[A-Za-z]:\/Users\/[^/:*?"<>|\r\n\s'"`),;]+(?: [A-Z][^/:*?"<>|\r\n\s'"`),;]+)?(?=\/)|[A-Za-z]:\/Users\/[^/:*?"<>|\r\n\s'"`),;]+/g;
const POSIX_HOME_RE = /\/(?:home|Users)\/[^/\\:*?"<>|\r\n\s'"`),;]+/g;

function redactNonLoopbackIpv4(text: string): string {
  return text.replace(IPV4_LITERAL_RE, (match) => {
    const scope = classifyIpAddress(match);
    return scope === "private" || scope === "blocked" ? "[PRIVATE_IP]" : match;
  });
}

function redactOsHomePaths(text: string): string {
  return text
    .replace(WIN_HOME_RE, "<USER_HOME>")
    .replace(WIN_HOME_SLASH_RE, "<USER_HOME>")
    .replace(POSIX_HOME_RE, "<USER_HOME>");
}

/**
 * Redact private keys, embedded URL credentials, sensitive query parameters,
 * auth headers, JWT/API-key style tokens, secret key=value pairs, cookie
 * headers, and non-loopback private/link-local IPv4 literals.
 */
export function redactSecretPatterns(text: string): string {
  if (!text) return "";
  const scrubbed = text
    .replace(PRIVATE_KEY_BLOCK_RE, "[REDACTED_KEY]")
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]@")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(BEARER_AUTH_RE, "Bearer [REDACTED]")
    .replace(BASIC_AUTH_RE, "Basic [REDACTED]")
    .replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
    .replace(SVM_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(PREFIXED_SECRET_RE, "[REDACTED_SECRET]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED_SECRET]")
    .replace(SLACK_TOKEN_RE, "[REDACTED_SECRET]")
    .replace(AWS_ACCESS_KEY_RE, "[REDACTED_SECRET]")
    .replace(GITLAB_TOKEN_RE, "[REDACTED_SECRET]")
    .replace(GOOGLE_API_KEY_RE, "[REDACTED_SECRET]")
    .replace(COOKIE_HEADER_RE, "$1: [REDACTED]")
    .replace(SECRET_KV_RE, "$1[REDACTED]")
    .replace(SESSION_EQ_RE, "$1[REDACTED]");
  return redactNonLoopbackIpv4(scrubbed);
}

/**
 * Redact secrets, personal OS home directories (Windows/macOS/Linux), and
 * absolute filesystem paths, optionally bounding output length.
 */
export function redactSensitiveText(value: unknown, maxChars = 0): string {
  if (typeof value !== "string") return "";
  const withSecretsRemoved = redactSecretPatterns(value);
  const withHomesRemoved = redactOsHomePaths(withSecretsRemoved);
  const scrubbed = redactAbsolutePaths(withHomesRemoved) ?? withHomesRemoved;
  if (maxChars > 0 && scrubbed.length > maxChars) {
    return `${scrubbed.slice(0, maxChars)}…[truncated]`;
  }
  return scrubbed;
}

/** Return only a redacted basename label for displaying a workspace/file path. */
export function pathBasenameLabel(rawPath: string | null | undefined): string | null {
  if (!rawPath || typeof rawPath !== "string") return null;
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned || cleaned === "/" || /^[A-Za-z]:$/.test(cleaned)) return null;
  const last = cleaned.split("/").filter(Boolean).pop() ?? "";
  if (!last) return null;
  return redactSecretPatterns(last).slice(0, 120);
}

export interface RedactableTurnItem {
  text?: string | null;
  name?: string | null;
  output?: string | null;
}

export interface RedactableTurn<TItem extends RedactableTurnItem = RedactableTurnItem> {
  items: readonly TItem[];
  error?: string | null;
}

export interface RedactTranscriptOptions {
  maxTextChars?: number;
  maxOutputChars?: number;
  maxErrorChars?: number;
}

/** Return a copy of transcript turns with item text/name/output and turn error redacted. */
export function redactTranscriptTurns<
  TItem extends RedactableTurnItem,
  TTurn extends RedactableTurn<TItem>,
>(
  turns: readonly TTurn[],
  options: RedactTranscriptOptions = {},
): TTurn[] {
  const maxTextChars = options.maxTextChars ?? 0;
  const maxOutputChars = options.maxOutputChars ?? 2048;
  const maxErrorChars = options.maxErrorChars ?? 400;
  return turns.map((turn) => {
    const items = turn.items.map((item) => {
      const next: TItem = { ...item };
      if (typeof item.text === "string") {
        next.text = redactSensitiveText(item.text, maxTextChars);
      }
      if (typeof item.name === "string") {
        next.name = redactSensitiveText(item.name, 120);
      }
      if (typeof item.output === "string") {
        next.output = redactSensitiveText(item.output, maxOutputChars);
      }
      return next;
    });
    const nextTurn: TTurn = { ...turn, items };
    if (typeof turn.error === "string") {
      nextTurn.error = redactSensitiveText(turn.error, maxErrorChars);
    }
    return nextTurn;
  });
}
