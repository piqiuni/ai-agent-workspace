import path from "node:path";
import { stripUtf8Bom } from "../jsonBom.js";
import {
  deleteClaudeMcpEntry,
  parseClaudeMcpServers,
  readClaudeJson,
  writeClaudeMcpEntry,
} from "./claudeMcp.js";
import {
  atomicWriteFile,
  assertNotSymlinkFile,
  McpSkillsError,
  readBoundedFile,
  resolveHomeDir,
} from "./fsFence.js";
import {
  deleteCodexMcpServer,
  parseCodexMcpServers,
  upsertCodexMcpServer,
} from "./tomlMcp.js";

export const MCP_SOURCES = ["codex", "claude"] as const;
export type McpSource = (typeof MCP_SOURCES)[number];

export type McpSourceLabel = "codex-global" | "claude-global";
export type McpTransport = "stdio" | "http" | "sse";

export const MASKED_SECRET = "••••" as const;
export const MCP_CONFIG_MAX_BYTES = 512 * 1024;
export const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const HEADER_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 1_024;
const MAX_MAP_KEYS = 64;
const MAX_SECRET_LENGTH = 8_192;

export interface McpMaskedKeyEntry {
  key: string;
  masked: typeof MASKED_SECRET;
}

export interface McpServerView {
  id: string;
  name: string;
  source: McpSource;
  sourceLabel: McpSourceLabel;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  envKeys: McpMaskedKeyEntry[];
  headerKeys: McpMaskedKeyEntry[];
}

export interface McpListResponse {
  servers: McpServerView[];
  sources: Array<{
    source: McpSource;
    sourceLabel: McpSourceLabel;
    exists: boolean;
    count: number;
  }>;
}

export interface UpsertMcpServerInput {
  transport?: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  enabled?: boolean;
  env?: Record<string, string>;
  keepEnvKeys?: string[];
  removeEnvKeys?: string[];
  headers?: Record<string, string>;
  keepHeaderKeys?: string[];
  removeHeaderKeys?: string[];
}

interface SourceLocation {
  source: McpSource;
  sourceLabel: McpSourceLabel;
  filePath: string;
}

export function isMcpSource(value: string): value is McpSource {
  return value === "codex" || value === "claude";
}

function sourceLocation(source: McpSource): SourceLocation {
  const home = resolveHomeDir();
  if (source === "codex") {
    const override = process.env.CODEX_HUB_CODEX_CONFIG?.trim();
    return {
      source: "codex",
      sourceLabel: "codex-global",
      filePath: override ? path.resolve(override) : path.join(home, ".codex", "config.toml"),
    };
  }
  const override = process.env.CODEX_HUB_CLAUDE_CONFIG?.trim();
  return {
    source: "claude",
    sourceLabel: "claude-global",
    filePath: override ? path.resolve(override) : path.join(home, ".claude.json"),
  };
}

function assertValidServerName(name: string): string {
  const trimmed = String(name ?? "").trim();
  if (!MCP_NAME_PATTERN.test(trimmed)) {
    throw new McpSkillsError(
      "MCP server name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
      400,
    );
  }
  return trimmed;
}

function assertNoControlChars(value: string, label: string, maxLength: number): string {
  if (value.length > maxLength || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
    throw new McpSkillsError(
      `${label} contains unsupported characters or exceeds length limit`,
      400,
    );
  }
  return value;
}

function maskKeys(record: Record<string, string>): McpMaskedKeyEntry[] {
  return Object.keys(record)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, masked: MASKED_SECRET }));
}

function inferTransport(
  explicit: unknown,
  command: string | null,
  url: string | null,
): McpTransport {
  if (explicit === "stdio" || explicit === "http" || explicit === "sse") {
    return explicit;
  }
  if (url) {
    return /\/sse(?:$|\?)/i.test(url) ? "sse" : "http";
  }
  return command ? "stdio" : "stdio";
}

function toView(
  source: McpSource,
  sourceLabel: McpSourceLabel,
  raw: {
    name: string;
    transport?: unknown;
    command: string | null;
    args: string[];
    url: string | null;
    enabled: boolean;
    env: Record<string, string>;
    headers: Record<string, string>;
  },
): McpServerView {
  return {
    id: `${source}:${raw.name}`,
    name: raw.name,
    source,
    sourceLabel,
    transport: inferTransport(raw.transport, raw.command, raw.url),
    command: raw.command,
    args: raw.args,
    url: raw.url,
    enabled: raw.enabled,
    envKeys: maskKeys(raw.env),
    headerKeys: maskKeys(raw.headers),
  };
}

function mergeSecretMap(
  existing: Record<string, string>,
  incoming: Record<string, string> | undefined,
  keepKeys: string[] | undefined,
  removeKeys: string[] | undefined,
  keyPattern: RegExp,
  label: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  const keepSet = Array.isArray(keepKeys) ? new Set(keepKeys) : null;
  const removeSet = Array.isArray(removeKeys) ? new Set(removeKeys) : null;

  for (const [k, v] of Object.entries(existing)) {
    if (keepSet && !keepSet.has(k)) continue;
    if (removeSet && removeSet.has(k)) continue;
    next[k] = v;
  }

  if (incoming !== undefined) {
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      throw new McpSkillsError(`${label} must be a key-value object`, 400);
    }
    for (const [rawKey, rawVal] of Object.entries(incoming)) {
      const key = rawKey.trim();
      if (!keyPattern.test(key)) {
        throw new McpSkillsError(`invalid ${label} key: ${key}`, 400);
      }
      if (typeof rawVal !== "string") {
        throw new McpSkillsError(`${label} value for ${key} must be a string`, 400);
      }
      if (rawVal === MASKED_SECRET) {
        if (Object.prototype.hasOwnProperty.call(existing, key)) {
          next[key] = existing[key]!;
        }
        continue;
      }
      if (rawVal.length > MAX_SECRET_LENGTH || rawVal.includes("\u0000")) {
        throw new McpSkillsError(`${label} value for ${key} is invalid or too long`, 400);
      }
      next[key] = rawVal;
    }
  }

  if (Object.keys(next).length > MAX_MAP_KEYS) {
    throw new McpSkillsError(`${label} cannot exceed ${MAX_MAP_KEYS} entries`, 400);
  }
  return next;
}

function validateUpsertBody(input: UpsertMcpServerInput): {
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
} {
  const rawCommand =
    typeof input.command === "string" && input.command.trim() ? input.command.trim() : null;
  const rawUrl = typeof input.url === "string" && input.url.trim() ? input.url.trim() : null;
  const transport = inferTransport(input.transport, rawCommand, rawUrl);
  let command: string | null = null;
  let args: string[] = [];
  let url: string | null = null;

  if (transport === "stdio") {
    if (!rawCommand) {
      throw new McpSkillsError("command is required for stdio MCP servers", 400);
    }
    command = assertNoControlChars(rawCommand, "command", MAX_ARG_LENGTH);
    if (input.args !== undefined) {
      if (!Array.isArray(input.args) || input.args.length > MAX_ARGS) {
        throw new McpSkillsError(`args must be an array of at most ${MAX_ARGS} strings`, 400);
      }
      args = input.args.map((arg, index) => {
        if (typeof arg !== "string") {
          throw new McpSkillsError(`args[${index}] must be a string`, 400);
        }
        return assertNoControlChars(arg, `args[${index}]`, MAX_ARG_LENGTH);
      });
    }
  } else {
    if (!rawUrl) {
      throw new McpSkillsError("url is required for HTTP/SSE MCP servers", 400);
    }
    assertNoControlChars(rawUrl, "url", MAX_ARG_LENGTH);
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new McpSkillsError("url must be a valid http:// or https:// URL", 400);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new McpSkillsError("url must use http:// or https://", 400);
    }
    url = rawUrl;
  }

  return { transport, command, args, url, enabled: input.enabled !== false };
}

export function listMcpServers(): McpListResponse {
  const servers: McpServerView[] = [];
  const sources: McpListResponse["sources"] = [];

  const codexLoc = sourceLocation("codex");
  assertNotSymlinkFile(codexLoc.filePath);
  const codexRead = readBoundedFile(codexLoc.filePath, MCP_CONFIG_MAX_BYTES);
  const codexParsed = codexRead ? parseCodexMcpServers(stripUtf8Bom(codexRead.content)) : [];
  for (const rec of codexParsed) {
    servers.push(toView("codex", codexLoc.sourceLabel, rec));
  }
  sources.push({
    source: "codex",
    sourceLabel: codexLoc.sourceLabel,
    exists: codexRead !== null,
    count: codexParsed.length,
  });

  const claudeLoc = sourceLocation("claude");
  const claudeDoc = readClaudeJson(claudeLoc.filePath, MCP_CONFIG_MAX_BYTES);
  const claudeParsed = parseClaudeMcpServers(claudeDoc.root);
  for (const rec of claudeParsed) {
    servers.push(toView("claude", claudeLoc.sourceLabel, rec));
  }
  sources.push({
    source: "claude",
    sourceLabel: claudeLoc.sourceLabel,
    exists: claudeDoc.exists,
    count: claudeParsed.length,
  });

  return { servers, sources };
}

export function upsertMcpServer(
  source: McpSource,
  rawName: string,
  input: UpsertMcpServerInput,
): McpServerView {
  const name = assertValidServerName(rawName);
  const loc = sourceLocation(source);

  if (source === "codex") {
    assertNotSymlinkFile(loc.filePath);
    const read = readBoundedFile(loc.filePath, MCP_CONFIG_MAX_BYTES);
    const currentText = read ? stripUtf8Bom(read.content) : "";
    const existing = parseCodexMcpServers(currentText).find((entry) => entry.name === name);
    const validated = validateUpsertBody({
      ...input,
      command: input.command === undefined ? existing?.command : input.command,
      args: input.args === undefined ? existing?.args : input.args,
      url: input.url === undefined ? existing?.url : input.url,
      enabled: input.enabled === undefined ? existing?.enabled ?? true : input.enabled,
    });
    const nextEnv = mergeSecretMap(
      existing?.env ?? {},
      input.env,
      input.keepEnvKeys,
      input.removeEnvKeys,
      ENV_KEY_PATTERN,
      "env",
    );
    const nextHeaders = mergeSecretMap(
      existing?.headers ?? {},
      input.headers,
      input.keepHeaderKeys,
      input.removeHeaderKeys,
      HEADER_KEY_PATTERN,
      "headers",
    );
    const nextText = upsertCodexMcpServer(currentText, name, {
      command: validated.command,
      args: validated.args,
      url: validated.url,
      enabled: validated.enabled,
      env: nextEnv,
      headers: nextHeaders,
      extraLines: existing?.extraLines ?? [],
    });
    atomicWriteFile(loc.filePath, nextText, 0o600);
    return toView("codex", loc.sourceLabel, {
      name,
      transport: validated.transport,
      command: validated.command,
      args: validated.args,
      url: validated.url,
      enabled: validated.enabled,
      env: nextEnv,
      headers: nextHeaders,
    });
  }

  const doc = readClaudeJson(loc.filePath, MCP_CONFIG_MAX_BYTES);
  const existing = parseClaudeMcpServers(doc.root).find((entry) => entry.name === name) ?? null;
  const validated = validateUpsertBody({
    ...input,
    transport:
      input.transport ??
      (existing?.transport === "stdio" ||
      existing?.transport === "http" ||
      existing?.transport === "sse"
        ? existing.transport
        : undefined),
    command: input.command === undefined ? existing?.command : input.command,
    args: input.args === undefined ? existing?.args : input.args,
    url: input.url === undefined ? existing?.url : input.url,
    enabled: input.enabled === undefined ? existing?.enabled ?? true : input.enabled,
  });
  const nextEnv = mergeSecretMap(
    existing?.env ?? {},
    input.env,
    input.keepEnvKeys,
    input.removeEnvKeys,
    ENV_KEY_PATTERN,
    "env",
  );
  const nextHeaders = mergeSecretMap(
    existing?.headers ?? {},
    input.headers,
    input.keepHeaderKeys,
    input.removeHeaderKeys,
    HEADER_KEY_PATTERN,
    "headers",
  );
  writeClaudeMcpEntry(loc.filePath, doc.root, name, existing?.raw ?? null, {
    transport: validated.transport,
    command: validated.command,
    args: validated.args,
    url: validated.url,
    enabled: validated.enabled,
    env: nextEnv,
    headers: nextHeaders,
  });
  return toView("claude", loc.sourceLabel, {
    name,
    transport: validated.transport,
    command: validated.command,
    args: validated.args,
    url: validated.url,
    enabled: validated.enabled,
    env: nextEnv,
    headers: nextHeaders,
  });
}

export function deleteMcpServer(source: McpSource, rawName: string): {
  deleted: true;
  source: McpSource;
  name: string;
} {
  const name = assertValidServerName(rawName);
  const loc = sourceLocation(source);

  if (source === "codex") {
    assertNotSymlinkFile(loc.filePath);
    const read = readBoundedFile(loc.filePath, MCP_CONFIG_MAX_BYTES);
    if (!read) {
      throw new McpSkillsError("MCP server not found", 404, "not_found");
    }
    const { nextText, deleted } = deleteCodexMcpServer(stripUtf8Bom(read.content), name);
    if (!deleted) {
      throw new McpSkillsError("MCP server not found", 404, "not_found");
    }
    atomicWriteFile(loc.filePath, nextText, 0o600);
    return { deleted: true, source, name };
  }

  deleteClaudeMcpEntry(loc.filePath, MCP_CONFIG_MAX_BYTES, name);
  return { deleted: true, source, name };
}
