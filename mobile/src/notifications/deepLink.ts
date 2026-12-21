import { isOpaquePushIdentifier } from "./contracts";

export interface OpaqueDeepLinkPolicy {
  readonly allowedSchemes: readonly string[];
  readonly allowedUniversalHosts: readonly string[];
  readonly maxUrlLength?: number;
}

export const DEFAULT_OPAQUE_DEEP_LINK_POLICY: OpaqueDeepLinkPolicy = Object.freeze({
  allowedSchemes: Object.freeze(["sovrel"]),
  allowedUniversalHosts: Object.freeze([]),
  maxUrlLength: 2048,
});

export type OpaqueDeepLinkParseResult =
  | { readonly ok: true; readonly targetHandle: string }
  | { readonly ok: false; readonly reason: "invalid_deep_link" };

function invalid(): OpaqueDeepLinkParseResult {
  return { ok: false, reason: "invalid_deep_link" };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function queryHandle(query: string): string | null {
  if (!query || query.includes("&") || query.includes(";")) return null;
  const match = /^h=([^=&]+)$/.exec(query);
  if (!match || !isOpaquePushIdentifier(match[1])) return null;
  return match[1];
}

/**
 * Accepts only `scheme://open?h=<opaque>` or
 * `https://<allowlisted-host>/open/<opaque>`. No credentials, extra query,
 * fragment, percent-encoded separators or wildcard hosts are accepted.
 */
export function parseOpaqueDeepLink(
  raw: string,
  policy: OpaqueDeepLinkPolicy = DEFAULT_OPAQUE_DEEP_LINK_POLICY,
): OpaqueDeepLinkParseResult {
  const maxLength = policy.maxUrlLength ?? 2048;
  if (
    typeof raw !== "string" ||
    !raw ||
    raw !== raw.trim() ||
    raw.length > maxLength ||
    raw.includes("#") ||
    /[\u0000-\u0020\u007f]/.test(raw)
  ) {
    return invalid();
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (!schemeMatch) return invalid();
  const scheme = schemeMatch[1]!.toLowerCase();

  if (scheme === "https") {
    const match = /^https:\/\/([^/?#]+)(\/[^?#]*)$/i.exec(raw);
    if (!match || raw.includes("?")) return invalid();
    const authority = match[1]!.toLowerCase();
    const allowed = policy.allowedUniversalHosts.some(
      (host) => host.toLowerCase() === authority,
    );
    if (!allowed || authority.includes("@") || authority.includes(":")) return invalid();
    const path = match[2]!;
    const pathMatch = /^\/open\/([A-Za-z0-9_-]+)$/.exec(path);
    if (!pathMatch || !isOpaquePushIdentifier(pathMatch[1])) return invalid();
    return { ok: true, targetHandle: pathMatch[1]! };
  }

  const allowedSchemes = new Set(policy.allowedSchemes.map((item) => item.toLowerCase()));
  const unsafeSchemes = new Set(["http", "https", "javascript", "data", "file", "content", "intent"]);
  if (!allowedSchemes.has(scheme) || unsafeSchemes.has(scheme)) return invalid();
  const custom = new RegExp(
    `^${escapeRegExp(scheme)}://([^/?#]+)(\\/)?(?:\\?([^#]*))?$`,
    "i",
  ).exec(raw);
  if (!custom) return invalid();
  if (custom[1]!.toLowerCase() !== "open") return invalid();
  if (custom[2] && custom[2] !== "/") return invalid();
  const handle = queryHandle(custom[3] ?? "");
  return handle ? { ok: true, targetHandle: handle } : invalid();
}
