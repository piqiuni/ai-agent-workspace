import crypto from "node:crypto";
import {
  countActiveMcpTokensForUser,
  deleteMcpTokenForUser,
  findMcpTokenByHash,
  insertMcpToken,
  listMcpTokensForUser,
  revokeMcpTokenForUser,
  touchMcpTokenLastUsed,
  updateMcpTokenForUser,
  type McpTokenRow,
} from "../db/mcpTokens.js";
import {
  EXTERNAL_MCP_DISPLAY_PREFIX_LENGTH,
  EXTERNAL_MCP_MAX_EXPIRY_DAYS,
  EXTERNAL_MCP_MAX_TOKEN_LENGTH,
  EXTERNAL_MCP_MAX_TOKENS_PER_USER,
  EXTERNAL_MCP_MIN_TOKEN_LENGTH,
  EXTERNAL_MCP_SCOPES,
  EXTERNAL_MCP_TOKEN_PREFIX,
  type ExternalMcpScope,
  type ExternalMcpTokenStatus,
  type ExternalMcpTokenView,
  type VerifiedExternalMcpToken,
} from "./types.js";

const SCOPE_SET = new Set<string>(EXTERNAL_MCP_SCOPES);
const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_BODY_PATTERN = /^svm_[A-Za-z0-9_-]+$/;

export function hashExternalMcpToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function hashesEqual(leftHex: string, rightHex: string): boolean {
  if (leftHex.length !== rightHex.length || leftHex.length === 0) return false;
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function generateExternalMcpToken(): {
  plaintext: string;
  prefix: string;
  tokenHash: string;
} {
  const plaintext = `${EXTERNAL_MCP_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, EXTERNAL_MCP_DISPLAY_PREFIX_LENGTH),
    tokenHash: hashExternalMcpToken(plaintext),
  };
}

export function normalizeScopes(input: unknown): ExternalMcpScope[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const selected = new Set<ExternalMcpScope>();
  for (const entry of input) {
    if (typeof entry !== "string" || !SCOPE_SET.has(entry)) return null;
    selected.add(entry as ExternalMcpScope);
  }
  return EXTERNAL_MCP_SCOPES.filter((scope) => selected.has(scope));
}

export function parseStoredScopes(scopesJson: string): ExternalMcpScope[] {
  try {
    const parsed = JSON.parse(scopesJson) as unknown;
    return normalizeScopes(parsed) ?? [];
  } catch {
    return [];
  }
}

export function normalizeTokenName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 80 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export function resolveExpiryTimestamp(
  expiresInDays: unknown,
  now: number,
): number | null | false {
  if (expiresInDays === undefined || expiresInDays === null || expiresInDays === "") {
    return null;
  }
  const days = typeof expiresInDays === "number" ? expiresInDays : Number(expiresInDays);
  if (!Number.isInteger(days) || days < 1 || days > EXTERNAL_MCP_MAX_EXPIRY_DAYS) {
    return false;
  }
  return now + days * DAY_MS;
}

function tokenStatus(row: McpTokenRow, now: number): ExternalMcpTokenStatus {
  if (row.revokedAt !== null) return "revoked";
  if (row.expiresAt !== null && row.expiresAt <= now) return "expired";
  return "active";
}

export function toExternalMcpTokenView(row: McpTokenRow, now = Date.now()): ExternalMcpTokenView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.tokenPrefix,
    scopes: parseStoredScopes(row.scopesJson),
    status: tokenStatus(row, now),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

export class McpTokenStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "McpTokenStoreError";
  }
}

export function createTokenForUser(
  userId: string,
  input: { name: unknown; scopes: unknown; expiresInDays?: unknown },
  now = Date.now(),
): { token: ExternalMcpTokenView; plaintextToken: string } {
  const name = normalizeTokenName(input.name);
  if (!name) {
    throw new McpTokenStoreError(400, "invalid_name", "token name must be 1-80 characters");
  }
  const scopes = normalizeScopes(input.scopes);
  if (!scopes) {
    throw new McpTokenStoreError(
      400,
      "invalid_scopes",
      "scopes must be a non-empty subset of permitted external MCP scopes",
    );
  }
  const expiresAt = resolveExpiryTimestamp(input.expiresInDays, now);
  if (expiresAt === false) {
    throw new McpTokenStoreError(
      400,
      "invalid_expiry",
      `expiresInDays must be an integer between 1 and ${EXTERNAL_MCP_MAX_EXPIRY_DAYS}`,
    );
  }
  if (countActiveMcpTokensForUser(userId, now) >= EXTERNAL_MCP_MAX_TOKENS_PER_USER) {
    throw new McpTokenStoreError(
      409,
      "token_limit_reached",
      `maximum of ${EXTERNAL_MCP_MAX_TOKENS_PER_USER} active external MCP tokens reached`,
    );
  }

  const generated = generateExternalMcpToken();
  const row = insertMcpToken({
    id: crypto.randomUUID(),
    userId,
    name,
    tokenPrefix: generated.prefix,
    tokenHash: generated.tokenHash,
    scopesJson: JSON.stringify(scopes),
    createdAt: now,
    expiresAt,
  });
  return {
    token: toExternalMcpTokenView(row, now),
    plaintextToken: generated.plaintext,
  };
}

export function listTokensForUser(userId: string, now = Date.now()): ExternalMcpTokenView[] {
  return listMcpTokensForUser(userId).map((row) => toExternalMcpTokenView(row, now));
}

export function updateTokenForUser(
  userId: string,
  id: string,
  input: { name?: unknown; scopes?: unknown },
  now = Date.now(),
): ExternalMcpTokenView | null {
  const patch: { name?: string; scopesJson?: string } = {};
  if (Object.prototype.hasOwnProperty.call(input, "name")) {
    const name = normalizeTokenName(input.name);
    if (!name) {
      throw new McpTokenStoreError(400, "invalid_name", "token name must be 1-80 characters");
    }
    patch.name = name;
  }
  if (Object.prototype.hasOwnProperty.call(input, "scopes")) {
    const scopes = normalizeScopes(input.scopes);
    if (!scopes) {
      throw new McpTokenStoreError(
        400,
        "invalid_scopes",
        "scopes must be a non-empty subset of permitted external MCP scopes",
      );
    }
    patch.scopesJson = JSON.stringify(scopes);
  }
  if (patch.name === undefined && patch.scopesJson === undefined) {
    throw new McpTokenStoreError(400, "empty_update", "provide name or scopes to update");
  }
  const updated = updateMcpTokenForUser(userId, id, patch);
  return updated ? toExternalMcpTokenView(updated, now) : null;
}

export function revokeTokenForUser(
  userId: string,
  id: string,
  now = Date.now(),
): ExternalMcpTokenView | null {
  const revoked = revokeMcpTokenForUser(userId, id, now);
  return revoked ? toExternalMcpTokenView(revoked, now) : null;
}

export function deleteTokenForUser(userId: string, id: string): boolean {
  return deleteMcpTokenForUser(userId, id);
}

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match || !match[1]) return null;
  return match[1];
}

export function verifyBearerToken(
  rawToken: string,
  now = Date.now(),
): VerifiedExternalMcpToken | null {
  if (
    rawToken.length < EXTERNAL_MCP_MIN_TOKEN_LENGTH ||
    rawToken.length > EXTERNAL_MCP_MAX_TOKEN_LENGTH ||
    !TOKEN_BODY_PATTERN.test(rawToken)
  ) {
    return null;
  }
  const candidateHash = hashExternalMcpToken(rawToken);
  const row = findMcpTokenByHash(candidateHash);
  if (!row) return null;
  if (!hashesEqual(candidateHash, row.tokenHash)) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt !== null && row.expiresAt <= now) return null;
  const scopes = parseStoredScopes(row.scopesJson);
  if (scopes.length === 0) return null;
  touchMcpTokenLastUsed(row.id, now);
  const view = toExternalMcpTokenView({ ...row, lastUsedAt: now }, now);
  return { ...view, userId: row.userId };
}

export function tokenHasScope(
  token: { scopes: readonly ExternalMcpScope[] },
  required: ExternalMcpScope,
): boolean {
  return token.scopes.includes(required);
}
