import type { ProviderId } from "../../contracts.js";
import { providerCapabilityDescriptor } from "../../providers.js";
import type { ComposerAuthorizationTarget } from "./composerAuthorization.js";
import type { ResolvedComposerSession } from "./gatewayComposerSource.js";
import type {
  MobileComposerSnapshot,
} from "./composerModelTypes.js";
import type { SessionInputTarget } from "./sessionInputTypes.js";

const SESSION_STATES = new Set([
  "running",
  "waiting",
  "completed",
  "failed",
  "idle",
  "outcome-unknown",
]);

export function providerDescriptor(resolved: ResolvedComposerSession) {
  return providerCapabilityDescriptor(resolved.host, resolved.session.provider, {
    sessionId: bareNativeId(resolved),
  });
}

export function authorizationTarget(
  sessionId: string,
  resolved: ResolvedComposerSession,
): ComposerAuthorizationTarget {
  return { sessionId, workspaceId: resolved.workspaceId };
}

export function sessionInputTarget(
  resolved: ResolvedComposerSession,
): SessionInputTarget {
  const nativeId = bareNativeId(resolved);
  const threadId =
    resolved.session.provider === "claude-code"
      ? `claude:${nativeId}`
      : resolved.session.provider === "agy"
        ? `agy:${nativeId}`
        : nativeId;
  return {
    provider: resolved.session.provider,
    nativeId,
    threadId,
  };
}

export function wireProvider(provider: ProviderId): "codex" | "claude" | "agy" {
  return provider === "claude-code"
    ? "claude"
    : provider === "agy"
      ? "agy"
      : "codex";
}

export function normalizeSessionState(
  value: string | null | undefined,
): MobileComposerSnapshot["sessionState"] {
  const normalized = String(value ?? "").trim().toLowerCase().replaceAll("_", "-");
  return SESSION_STATES.has(normalized)
    ? (normalized as MobileComposerSnapshot["sessionState"])
    : "outcome-unknown";
}

function bareNativeId(resolved: ResolvedComposerSession): string {
  const raw = resolved.session.nativeId;
  if (resolved.session.provider === "agy" && raw.startsWith("agy:")) {
    return raw.slice("agy:".length);
  }
  if (
    resolved.session.provider === "claude-code" &&
    raw.startsWith("claude:")
  ) {
    return raw.slice("claude:".length);
  }
  return raw;
}
