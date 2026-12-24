import { parseJsonStripBom, stripUtf8Bom } from "../jsonBom.js";
import {
  atomicWriteFile,
  assertNotSymlinkFile,
  McpSkillsError,
  readBoundedFile,
} from "./fsFence.js";

export interface ClaudeMcpRecord {
  name: string;
  transport?: unknown;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  env: Record<string, string>;
  headers: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface ClaudeMcpWriteInput {
  transport: "stdio" | "http" | "sse";
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  env: Record<string, string>;
  headers: Record<string, string>;
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function readClaudeJson(
  filePath: string,
  maxBytes: number,
): { exists: boolean; root: Record<string, unknown> } {
  assertNotSymlinkFile(filePath);
  const read = readBoundedFile(filePath, maxBytes);
  if (read === null) {
    return { exists: false, root: {} };
  }
  const trimmed = stripUtf8Bom(read.content).trim();
  if (!trimmed) {
    return { exists: true, root: {} };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonStripBom(trimmed);
  } catch {
    throw new McpSkillsError("Claude MCP config JSON is malformed", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpSkillsError("Claude MCP config JSON root must be an object", 400);
  }
  return { exists: true, root: parsed as Record<string, unknown> };
}

export function parseClaudeMcpServers(root: Record<string, unknown>): ClaudeMcpRecord[] {
  const mcpServers = root.mcpServers;
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return [];
  }
  const out: ClaudeMcpRecord[] = [];
  for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const command =
      typeof entry.command === "string" && entry.command.trim() ? entry.command : null;
    const url = typeof entry.url === "string" && entry.url.trim() ? entry.url : null;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === "string")
      : [];
    const enabled = entry.disabled === true ? false : entry.enabled === false ? false : true;
    out.push({
      name,
      transport: entry.type,
      command,
      args,
      url,
      enabled,
      env: normalizeStringMap(entry.env),
      headers: normalizeStringMap(entry.headers),
      raw: entry,
    });
  }
  return out;
}

export function writeClaudeMcpEntry(
  filePath: string,
  root: Record<string, unknown>,
  name: string,
  existingRaw: Record<string, unknown> | null,
  input: ClaudeMcpWriteInput,
): void {
  const existingMap =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};

  // Preserve unknown properties on the existing Claude MCP entry.
  const nextEntry: Record<string, unknown> = existingRaw ? { ...existingRaw } : {};
  delete nextEntry.command;
  delete nextEntry.args;
  delete nextEntry.url;
  delete nextEntry.env;
  delete nextEntry.headers;
  delete nextEntry.disabled;
  delete nextEntry.enabled;

  nextEntry.type = input.transport;
  if (input.command) {
    nextEntry.command = input.command;
    if (input.args.length > 0) nextEntry.args = input.args;
  }
  if (input.url) {
    nextEntry.url = input.url;
  }
  if (!input.enabled) {
    nextEntry.disabled = true;
  }
  if (Object.keys(input.env).length > 0) {
    nextEntry.env = input.env;
  }
  if (Object.keys(input.headers).length > 0) {
    nextEntry.headers = input.headers;
  }

  existingMap[name] = nextEntry;
  const nextRoot = { ...root, mcpServers: existingMap };
  atomicWriteFile(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, 0o600);
}

export function deleteClaudeMcpEntry(
  filePath: string,
  maxBytes: number,
  name: string,
): void {
  const doc = readClaudeJson(filePath, maxBytes);
  if (
    !doc.exists ||
    !doc.root.mcpServers ||
    typeof doc.root.mcpServers !== "object" ||
    Array.isArray(doc.root.mcpServers)
  ) {
    throw new McpSkillsError("MCP server not found", 404, "not_found");
  }
  const map = { ...(doc.root.mcpServers as Record<string, unknown>) };
  if (!Object.prototype.hasOwnProperty.call(map, name)) {
    throw new McpSkillsError("MCP server not found", 404, "not_found");
  }
  delete map[name];
  const nextRoot = { ...doc.root, mcpServers: map };
  atomicWriteFile(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, 0o600);
}
