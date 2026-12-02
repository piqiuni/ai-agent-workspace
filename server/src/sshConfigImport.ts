import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SSH_CONFIG_MAX_BYTES = 256 * 1024;
export const SSH_CONFIG_MAX_LINES = 2_000;
export const SSH_CONFIG_MAX_LINE_LENGTH = 4_096;
export const SSH_CONFIG_MAX_VALUE_LENGTH = 1_024;
export const SSH_CONFIG_MAX_CANDIDATES = 200;
export const SSH_CONFIG_MAX_ALIASES_PER_BLOCK = 20;

export type SshConfigSkipReason = "wildcard" | "invalid" | "duplicate";

export interface SshConfigSkipped {
  aliases: string[];
  reason: SshConfigSkipReason;
  detail: string;
}

export interface SshConfigCandidate {
  /** One importable alias from the source Host block. */
  alias: string;
  /** Every alias covered by the same Host block. */
  aliases: string[];
  /** `[user@]hostname` using the block's HostName, or the alias itself. */
  target: string;
  hostName: string | null;
  user: string | null;
  port: number | null;
  /** A reference only. The file is never opened by this module. */
  identityFile: string | null;
}

export interface SshConfigImportResult {
  /** A stable label, never an absolute home directory. */
  source: string;
  candidates: SshConfigCandidate[];
  skipped: SshConfigSkipped[];
}

export class SshConfigImportError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "SshConfigImportError";
    this.status = status;
  }
}

interface SshConfigLocation {
  filePath: string;
  label: string;
}

interface RawHostBlock {
  aliases: string[];
  hostName: string | null;
  user: string | null;
  port: number | null;
  identityFile: string | null;
  invalid: string | null;
}

const HOST_ALIAS_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
const HOST_NAME_PATTERN = /^[A-Za-z0-9_.:[\]-]{1,200}$/;
const USER_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function homeDir(): string {
  if (process.platform === "win32") {
    return process.env.USERPROFILE?.trim() || os.homedir();
  }
  return process.env.HOME?.trim() || os.homedir();
}

function location(): SshConfigLocation {
  const override = process.env.CODEX_HUB_SSH_CONFIG?.trim();
  if (override) {
    return { filePath: override, label: "CODEX_HUB_SSH_CONFIG" };
  }
  return {
    filePath: path.join(homeDir(), ".ssh", "config"),
    label: process.platform === "win32" ? "%USERPROFILE%/.ssh/config" : "~/.ssh/config",
  };
}

function expandHomeReference(value: string): string {
  const home = homeDir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  if (value === "%d") return home;
  if (value.startsWith("%d/") || value.startsWith("%d\\")) {
    return path.join(home, value.slice(3));
  }
  return value;
}

function tokenize(line: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;

  for (const character of line) {
    if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }
    if (character === "#" && !started) break;
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === " " || character === "\t") {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }

  if (quote !== null) return null;
  if (started) tokens.push(current);
  return tokens;
}

function isWildcardAlias(alias: string): boolean {
  return /[*?[\]!]/.test(alias);
}

function firstToken(tokens: string[]): string | null {
  const value = tokens[0]?.trim() ?? "";
  return value ? value : null;
}

function safeValue(value: string): string | null {
  if (value.length > SSH_CONFIG_MAX_VALUE_LENGTH) return null;
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) return null;
  return value;
}

function readBoundedConfig(filePath: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SshConfigImportError(
        `SSH config not found (${location().label})`,
        404,
      );
    }
    throw new SshConfigImportError("SSH config could not be read", 500);
  }
  if (!stat.isFile()) {
    throw new SshConfigImportError("SSH config is not a file", 400);
  }
  if (stat.size > SSH_CONFIG_MAX_BYTES) {
    throw new SshConfigImportError("SSH config is too large", 413);
  }

  let descriptor: number;
  try {
    descriptor = fs.openSync(filePath, "r");
  } catch {
    throw new SshConfigImportError("SSH config could not be read", 500);
  }
  try {
    // Read at most one byte past the cap so a file that grows between stat and
    // read is still rejected without ever buffering the whole thing.
    const buffer = Buffer.alloc(SSH_CONFIG_MAX_BYTES + 1);
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytes > SSH_CONFIG_MAX_BYTES) {
      throw new SshConfigImportError("SSH config is too large", 413);
    }
    return buffer.subarray(0, bytes).toString("utf8");
  } catch (error) {
    if (error instanceof SshConfigImportError) throw error;
    throw new SshConfigImportError("SSH config could not be read", 500);
  } finally {
    fs.closeSync(descriptor);
  }
}

function parseBlocks(text: string): RawHostBlock[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > SSH_CONFIG_MAX_LINES) {
    throw new SshConfigImportError("SSH config has too many lines", 413);
  }

  const blocks: RawHostBlock[] = [];
  let current: RawHostBlock | null = null;
  let ignoredMatchBlock = false;

  const closeBlock = () => {
    if (!current) return;
    blocks.push(current);
    current = null;
  };

  for (const line of lines) {
    if (line.length > SSH_CONFIG_MAX_LINE_LENGTH) {
      throw new SshConfigImportError("SSH config contains an overlong line", 400);
    }
    const tokens = tokenize(line);
    if (tokens === null) {
      throw new SshConfigImportError("SSH config contains an invalid quoted value", 400);
    }
    if (tokens.length === 0) continue;
    const directive = tokens[0]?.toLowerCase() ?? "";

    if (directive === "host") {
      closeBlock();
      ignoredMatchBlock = false;
      const aliases = tokens.slice(1).map((alias) => alias.trim()).filter(Boolean);
      if (aliases.length > SSH_CONFIG_MAX_ALIASES_PER_BLOCK) {
        throw new SshConfigImportError(
          "SSH config has too many aliases in one Host block",
          413,
        );
      }
      current = {
        aliases,
        hostName: null,
        user: null,
        port: null,
        identityFile: null,
        invalid: aliases.length === 0 ? "Host alias is missing" : null,
      };
      continue;
    }

    if (directive === "match") {
      // Match changes the directive context. Its body must never be attributed
      // to the preceding Host block.
      closeBlock();
      ignoredMatchBlock = true;
      continue;
    }

    if (!current || ignoredMatchBlock) continue;
    const value = firstToken(tokens.slice(1));
    if (!value) continue;
    const clean = safeValue(value);
    if (!clean) {
      current.invalid = "SSH config value is invalid";
      continue;
    }

    if (directive === "hostname") {
      if (current.hostName === null) current.hostName = clean;
    } else if (directive === "user") {
      if (current.user === null) current.user = clean;
    } else if (directive === "port") {
      const port = Number(clean);
      if (current.port === null) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          current.invalid = "SSH Port is invalid";
        } else {
          current.port = port;
        }
      }
    } else if (directive === "identityfile") {
      if (current.identityFile === null) {
        if (clean.toLowerCase() !== "none") {
          current.identityFile = expandHomeReference(clean);
        }
      }
    }
    // Comments and unknown directives are intentionally not retained.
  }

  closeBlock();
  return blocks;
}

/**
 * Read the current OS SSH config without opening any referenced key file.
 *
 * Only Host, HostName, User, Port and IdentityFile are interpreted. Comments,
 * unknown directives and Match bodies are dropped. Wildcard Host blocks fail
 * closed because SSH pattern semantics cannot be represented as one Host.
 */
export function readSshConfigHosts(): SshConfigImportResult {
  const source = location();
  const text = readBoundedConfig(source.filePath);
  const blocks = parseBlocks(text);
  const candidates: SshConfigCandidate[] = [];
  const skipped: SshConfigSkipped[] = [];
  const seenAliases = new Set<string>();

  for (const block of blocks) {
    if (block.aliases.length === 0) continue;
    if (block.aliases.some(isWildcardAlias)) {
      skipped.push({
        aliases: block.aliases,
        reason: "wildcard",
        detail: "Wildcard Host patterns are not imported",
      });
      continue;
    }
    if (block.invalid) {
      skipped.push({
        aliases: block.aliases,
        reason: "invalid",
        detail: block.invalid,
      });
      continue;
    }
    if (!block.aliases.every((alias) => HOST_ALIAS_PATTERN.test(alias))) {
      skipped.push({
        aliases: block.aliases,
        reason: "invalid",
        detail: "Host alias contains unsupported characters",
      });
      continue;
    }
    if (block.user !== null && !USER_PATTERN.test(block.user)) {
      skipped.push({
        aliases: block.aliases,
        reason: "invalid",
        detail: "SSH User contains unsupported characters",
      });
      continue;
    }
    if (block.hostName !== null && !HOST_NAME_PATTERN.test(block.hostName)) {
      skipped.push({
        aliases: block.aliases,
        reason: "invalid",
        detail: "SSH HostName contains unsupported characters",
      });
      continue;
    }

    for (const alias of block.aliases) {
      if (seenAliases.has(alias)) {
        skipped.push({
          aliases: [alias],
          reason: "duplicate",
          detail: "Host alias appears in an earlier block",
        });
        continue;
      }
      seenAliases.add(alias);
      const hostName = block.hostName ?? alias;
      const target = block.user ? `${block.user}@${hostName}` : hostName;
      if (target.length > 200 || !/^[A-Za-z0-9_.@:/[\]-]{1,200}$/.test(target)) {
        skipped.push({
          aliases: [alias],
          reason: "invalid",
          detail: "SSH target cannot be represented as a Host",
        });
        continue;
      }
      if (candidates.length >= SSH_CONFIG_MAX_CANDIDATES) {
        throw new SshConfigImportError("SSH config has too many Host entries", 413);
      }
      candidates.push({
        alias,
        aliases: block.aliases,
        target,
        hostName: block.hostName,
        user: block.user,
        port: block.port,
        identityFile: block.identityFile,
      });
    }
  }

  return {
    source: source.label,
    candidates,
    skipped,
  };
}
