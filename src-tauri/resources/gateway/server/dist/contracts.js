export const PROVIDER_IDS = ["codex", "agy", "claude-code"];
export const PROVIDER_CAPABILITIES = [
    "discover",
    "read",
    "stream",
    "send",
    "interrupt",
    "approval",
    "fork",
    "slash",
    "mention",
];
export function conversationIdentityKey(identity) {
    const instanceId = identity.providerInstanceId;
    const providerInstanceId = instanceId == null || instanceId.trim() === "" ? "default" : instanceId;
    return `conversation:v1:${JSON.stringify([
        identity.providerId,
        providerInstanceId,
        identity.hostId,
        identity.nativeId,
    ])}`;
}
export const SESSION_OWNERSHIPS = [
    "hub-owned",
    "native-external",
    "linked-readonly",
    "unknown",
];
export const SESSION_LIVE_OWNERS = ["hub", "external"];
export const API_ERROR_CODES = [
    "unauthenticated",
    "forbidden",
    "validation_failed",
    "not_found",
    "conflict",
    "payload_too_large",
    "unsupported_media_type",
    "rate_limited",
    "upstream_failed",
    "internal_error",
    "invalid_operation_id",
    "idempotency_key_reused",
    "operation_in_progress",
    "operation_outcome_unknown",
];
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export function supportsIdempotency(method, pathname) {
    const normalizedMethod = method.toUpperCase();
    const apiPath = pathname.replace(/^\/api(?=\/)/, "");
    if (!MUTATING_METHODS.has(normalizedMethod) || !/^\/(?:users|agents|hosts)(?:\/|$)/.test(apiPath)) {
        return false;
    }
    if (normalizedMethod === "POST" &&
        (apiPath === "/agents" ||
            /^\/hosts\/[^/]+\/services\/?$/.test(apiPath) ||
            /^\/hosts\/[^/]+\/sessions\/[^/]+\/exec\/?$/.test(apiPath))) {
        return false;
    }
    return true;
}
export function apiErrorCodeForStatus(status) {
    switch (status) {
        case 400:
            return "validation_failed";
        case 401:
            return "unauthenticated";
        case 403:
            return "forbidden";
        case 404:
            return "not_found";
        case 409:
            return "conflict";
        case 413:
            return "payload_too_large";
        case 415:
            return "unsupported_media_type";
        case 429:
            return "rate_limited";
        case 502:
        case 503:
        case 504:
            return "upstream_failed";
        default:
            return status >= 500 ? "internal_error" : "validation_failed";
    }
}
//# sourceMappingURL=contracts.js.map