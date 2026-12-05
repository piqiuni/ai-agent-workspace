/**
 * Lossless section-level TOML reader/updater for Codex `~/.codex/config.toml`
 * `[mcp_servers.<name>]` tables. All unrelated tables, comments, and formatting
 * are preserved byte-for-byte.
 */

export interface CodexMcpRecord {
  name: string;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Unknown keys inside [mcp_servers.<name>] preserved across edits. */
  extraLines: string[];
}

export interface CodexMcpWriteInput {
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  env: Record<string, string>;
  headers: Record<string, string>;
  extraLines?: string[];
}

interface TomlBlock {
  header: string | null;
  segments: string[] | null;
  lines: string[];
}

function stripInlineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseDottedKey(raw: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const text = raw.trim();
  if (!text) return null;

  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
    if (i >= text.length) break;

    const ch = text[i]!;
    if (ch === '"') {
      let value = "";
      i += 1;
      let closed = false;
      while (i < text.length) {
        const cur = text[i]!;
        if (cur === "\\" && i + 1 < text.length) {
          value += unescapeBasicChar(text[i + 1]!);
          i += 2;
          continue;
        }
        if (cur === '"') {
          i += 1;
          closed = true;
          break;
        }
        value += cur;
        i += 1;
      }
      if (!closed) return null;
      segments.push(value);
    } else if (ch === "'") {
      let value = "";
      i += 1;
      let closed = false;
      while (i < text.length) {
        const cur = text[i]!;
        if (cur === "'") {
          i += 1;
          closed = true;
          break;
        }
        value += cur;
        i += 1;
      }
      if (!closed) return null;
      segments.push(value);
    } else {
      let start = i;
      while (i < text.length && text[i] !== "." && text[i] !== " " && text[i] !== "\t") {
        i += 1;
      }
      const bare = text.slice(start, i);
      if (!/^[A-Za-z0-9_-]+$/.test(bare)) return null;
      segments.push(bare);
    }

    while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
    if (i < text.length) {
      if (text[i] !== ".") return null;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function unescapeBasicChar(ch: string): string {
  switch (ch) {
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case '"':
      return '"';
    case "\\":
      return "\\";
    default:
      return ch;
  }
}

function parseHeaderLine(line: string): string[] | null {
  const trimmed = stripInlineComment(line).trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  if (trimmed.startsWith("[[")) return null;
  return parseDottedKey(trimmed.slice(1, -1));
}

function splitKeyValue(line: string): { key: string; rawValue: string } | null {
  const cleaned = stripInlineComment(line).trim();
  if (!cleaned) return null;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "=") {
      const left = cleaned.slice(0, i).trim();
      const right = cleaned.slice(i + 1).trim();
      const parsedKey = parseDottedKey(left);
      if (!parsedKey || parsedKey.length !== 1) return null;
      return { key: parsedKey[0]!, rawValue: right };
    }
  }
  return null;
}

function parseTomlString(raw: string): string | null {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    let out = "";
    for (let i = 1; i < text.length - 1; i += 1) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length - 1) {
        out += unescapeBasicChar(text[i + 1]!);
        i += 1;
        continue;
      }
      out += ch;
    }
    return out;
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1);
  }
  return null;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseStringArray(raw: string): string[] | null {
  const text = raw.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  const items = splitTopLevelCommas(inner);
  const out: string[] = [];
  for (const item of items) {
    const parsed = parseTomlString(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

function parseInlineStringMap(raw: string): Record<string, string> | null {
  const text = raw.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner) return {};
  const entries = splitTopLevelCommas(inner);
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const kv = splitKeyValue(entry);
    if (!kv) return null;
    const val = parseTomlString(kv.rawValue);
    if (val === null) return null;
    out[kv.key] = val;
  }
  return out;
}

function splitBlocks(tomlText: string): { eol: string; blocks: TomlBlock[] } {
  const eol = tomlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = tomlText.length === 0 ? [] : tomlText.split(/\r?\n/);
  const blocks: TomlBlock[] = [{ header: null, segments: null, lines: [] }];

  let multilineDelimiter: '"""' | "'''" | null = null;
  for (const line of lines) {
    if (multilineDelimiter) {
      blocks[blocks.length - 1]!.lines.push(line);
      if (line.includes(multilineDelimiter)) multilineDelimiter = null;
      continue;
    }
    const headerSegments = parseHeaderLine(line);
    if (headerSegments) {
      blocks.push({ header: line, segments: headerSegments, lines: [line] });
      continue;
    }
    blocks[blocks.length - 1]!.lines.push(line);
    const cleaned = stripInlineComment(line);
    const tripleDouble = (cleaned.match(/"""/g) ?? []).length;
    const tripleSingle = (cleaned.match(/'''/g) ?? []).length;
    if (tripleDouble % 2 === 1) multilineDelimiter = '"""';
    else if (tripleSingle % 2 === 1) multilineDelimiter = "'''";
  }

  return { eol, blocks };
}

function escapeTomlString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")}"`;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeTomlString(key);
}

const KNOWN_MCP_KEYS = new Set([
  "command",
  "args",
  "url",
  "enabled",
  "env",
  "http_headers",
  "headers",
]);

export function parseCodexMcpServers(tomlText: string): CodexMcpRecord[] {
  const { blocks } = splitBlocks(tomlText);
  const byName = new Map<string, CodexMcpRecord>();

  const ensure = (name: string): CodexMcpRecord => {
    let rec = byName.get(name);
    if (!rec) {
      rec = {
        name,
        command: null,
        args: [],
        url: null,
        enabled: true,
        env: {},
        headers: {},
        extraLines: [],
      };
      byName.set(name, rec);
    }
    return rec;
  };

  for (const block of blocks) {
    const seg = block.segments;
    if (!seg || seg[0] !== "mcp_servers" || seg.length < 2) continue;
    const serverName = seg[1]!;
    const rec = ensure(serverName);

    if (seg.length === 2) {
      for (let i = 1; i < block.lines.length; i += 1) {
        const line = block.lines[i]!;
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const kv = splitKeyValue(line);
        if (!kv) {
          rec.extraLines.push(line);
          continue;
        }
        if (kv.key === "command") {
          const val = parseTomlString(kv.rawValue);
          if (val !== null) rec.command = val;
        } else if (kv.key === "url") {
          const val = parseTomlString(kv.rawValue);
          if (val !== null) rec.url = val;
        } else if (kv.key === "enabled") {
          if (kv.rawValue === "true") rec.enabled = true;
          else if (kv.rawValue === "false") rec.enabled = false;
        } else if (kv.key === "args") {
          const arr = parseStringArray(kv.rawValue);
          if (arr !== null) rec.args = arr;
        } else if (kv.key === "env") {
          const map = parseInlineStringMap(kv.rawValue);
          if (map !== null) Object.assign(rec.env, map);
        } else if (kv.key === "http_headers" || kv.key === "headers") {
          const map = parseInlineStringMap(kv.rawValue);
          if (map !== null) Object.assign(rec.headers, map);
        } else if (!KNOWN_MCP_KEYS.has(kv.key)) {
          rec.extraLines.push(line);
        }
      }
    } else if (seg.length === 3 && (seg[2] === "env" || seg[2] === "http_headers" || seg[2] === "headers")) {
      const targetMap = seg[2] === "env" ? rec.env : rec.headers;
      for (let i = 1; i < block.lines.length; i += 1) {
        const kv = splitKeyValue(block.lines[i]!);
        if (!kv) continue;
        const val = parseTomlString(kv.rawValue);
        if (val !== null) targetMap[kv.key] = val;
      }
    }
  }

  return [...byName.values()];
}

function renderServerBlocks(name: string, input: CodexMcpWriteInput): string[] {
  const key = formatTomlKey(name);
  const lines: string[] = [`[mcp_servers.${key}]`];
  if (input.command) {
    lines.push(`command = ${escapeTomlString(input.command)}`);
    if (input.args.length > 0) {
      lines.push(`args = [${input.args.map(escapeTomlString).join(", ")}]`);
    }
  }
  if (input.url) {
    lines.push(`url = ${escapeTomlString(input.url)}`);
  }
  if (input.enabled === false) {
    lines.push("enabled = false");
  }
  if (input.extraLines && input.extraLines.length > 0) {
    for (const extra of input.extraLines) {
      lines.push(extra);
    }
  }
  const envEntries = Object.entries(input.env).sort(([a], [b]) => a.localeCompare(b));
  if (envEntries.length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${key}.env]`);
    for (const [envKey, envVal] of envEntries) {
      lines.push(`${formatTomlKey(envKey)} = ${escapeTomlString(envVal)}`);
    }
  }
  const headerEntries = Object.entries(input.headers).sort(([a], [b]) => a.localeCompare(b));
  if (headerEntries.length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${key}.http_headers]`);
    for (const [headerKey, headerVal] of headerEntries) {
      lines.push(`${formatTomlKey(headerKey)} = ${escapeTomlString(headerVal)}`);
    }
  }
  return lines;
}

function isTargetServerBlock(segments: string[] | null, name: string): boolean {
  if (!segments || segments[0] !== "mcp_servers" || segments[1] !== name) return false;
  if (segments.length === 2) return true;
  return (
    segments.length === 3 &&
    (segments[2] === "env" || segments[2] === "http_headers" || segments[2] === "headers")
  );
}

export function upsertCodexMcpServer(
  tomlText: string,
  name: string,
  input: CodexMcpWriteInput,
): string {
  const { eol, blocks } = splitBlocks(tomlText);
  const rendered = renderServerBlocks(name, input);
  const kept: string[][] = [];
  let inserted = false;

  for (const block of blocks) {
    if (isTargetServerBlock(block.segments, name)) {
      if (!inserted) {
        kept.push([...rendered, ""]);
        inserted = true;
      }
      continue;
    }
    kept.push(block.lines);
  }

  if (!inserted) {
    const last = kept[kept.length - 1];
    if (last && last.length > 0 && last[last.length - 1] !== "") {
      last.push("");
    }
    kept.push(rendered);
  }

  const combined = kept.flat();
  while (combined.length > 0 && combined[combined.length - 1] === "") {
    combined.pop();
  }
  return combined.length > 0 ? `${combined.join(eol)}${eol}` : "";
}

export function deleteCodexMcpServer(
  tomlText: string,
  name: string,
): { nextText: string; deleted: boolean } {
  const { eol, blocks } = splitBlocks(tomlText);
  const kept: string[][] = [];
  let deleted = false;

  for (const block of blocks) {
    if (block.segments && block.segments[0] === "mcp_servers" && block.segments[1] === name) {
      deleted = true;
      continue;
    }
    kept.push(block.lines);
  }

  if (!deleted) return { nextText: tomlText, deleted: false };
  const combined = kept.flat();
  while (combined.length > 0 && combined[combined.length - 1] === "") {
    combined.pop();
  }
  return {
    nextText: combined.length > 0 ? `${combined.join(eol)}${eol}` : "",
    deleted: true,
  };
}
