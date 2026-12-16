import { applyEdits, findNodeAtLocation, modify, parseTree, type Node, type ParseError } from "jsonc-parser";

import { CliNativeConfigError } from "./types.js";

/**
 * Restricted config editors. They only replace declared scalar fields and
 * deliberately leave comments, unknown keys, ordering and line endings intact.
 */

export interface EditorResult {
  text: string;
  unknownFieldCount: number;
}

function controlFree(value: string): boolean {
  return !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value);
}

function tomlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function splitTomlValue(raw: string): { value: string; suffix: string } {
  let inString = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString && char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString && char === "#") {
      const before = raw.slice(0, index);
      const whitespace = before.match(/\s*$/)?.[0] ?? "";
      return { value: before.slice(0, before.length - whitespace.length), suffix: `${whitespace}${raw.slice(index)}` };
    }
  }
  return { value: raw.replace(/\s+$/, ""), suffix: raw.slice(raw.replace(/\s+$/, "").length) };
}

function tomlValueIsScalar(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !trimmed.startsWith("[") && !trimmed.startsWith("{");
}

export function editTomlScalars(
  text: string,
  updates: Record<string, string>,
  allowedPaths: readonly string[],
): EditorResult {
  const bom = text.startsWith("\uFEFF");
  const body = bom ? text.slice(1) : text;
  const lines = body.split(/(?<=\r?\n)/);
  const allowed = new Set(allowedPaths);
  for (const path of Object.keys(updates)) {
    if (!allowed.has(path)) {
      throw new CliNativeConfigError(400, "config_field_unsupported", `field ${path} is unsupported`);
    }
  }
  let tableStarted = false;
  let unknownFieldCount = 0;
  const found = new Map<string, number[]>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*\[/.test(line)) tableStarted = true;
    if (tableStarted) continue;
    const keyMatch = line.match(/^(\s*)([A-Za-z0-9_-]+)(\s*=\s*)([^\r\n]*?)(\r?\n)?$/);
    if (!keyMatch) continue;
    const key = keyMatch[2]!;
    if (allowed.has(key)) {
      const prior = found.get(key);
      if (prior) prior.push(index);
      else found.set(key, [index]);
    } else {
      unknownFieldCount += 1;
    }
  }

  for (const [key, indexes] of found) {
    if (indexes.length > 1) {
      throw new CliNativeConfigError(
        409,
        "config_duplicate_field",
        `native config contains duplicate top-level field ${key}`,
      );
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!controlFree(value)) {
      throw new CliNativeConfigError(400, "config_validation_failed", `field ${key} is invalid`);
    }
    const indexes = found.get(key);
    if (!indexes) continue;
    const index = indexes[0]!;
    const line = lines[index]!;
    const match = line.match(/^(\s*)([A-Za-z0-9_-]+)(\s*=\s*)([^\r\n]*?)(\r?\n)?$/);
    if (!match) continue;
    const parts = splitTomlValue(match[4]!);
    if (!tomlValueIsScalar(parts.value)) {
      throw new CliNativeConfigError(
        409,
        "config_parse_failed",
        `field ${key} is not a scalar value`,
      );
    }
    lines[index] = `${match[1]}${key}${match[3]}${tomlQuote(value)}${parts.suffix}${match[5] ?? ""}`;
  }

  const missing = Object.entries(updates).filter(([key]) => !found.has(key));
  if (missing.length > 0) {
    const eol = lines[0]?.endsWith("\r\n") ? "\r\n" : "\n";
    const additions = missing.map(([key, value]) => {
      if (!controlFree(value)) {
        throw new CliNativeConfigError(400, "config_validation_failed", `field ${key} is invalid`);
      }
      return `${key} = ${tomlQuote(value)}${eol}`;
    });
    const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
    const insertAt = firstTable >= 0 ? firstTable : lines.length;
    const prefixNeedsEol =
      insertAt > 0 && !lines[insertAt - 1]!.endsWith("\n") && !lines[insertAt - 1]!.endsWith("\r");
    if (prefixNeedsEol) additions.unshift(eol);
    lines.splice(insertAt, 0, ...additions);
  }

  const next = `${bom ? "\uFEFF" : ""}${lines.join("")}`;
  if (next === text) return { text, unknownFieldCount };
  if (/^(?:.*\r?\n)?\s*\[\s*$/.test(next)) {
    throw new CliNativeConfigError(409, "config_parse_failed", "edited TOML is incomplete");
  }
  return { text: next, unknownFieldCount };
}

function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (!root || errors.length > 0 || root.type !== "object") {
    throw new CliNativeConfigError(409, "config_parse_failed", "native JSON config could not be parsed");
  }
  return root;
}

export function editJsoncScalars(
  text: string,
  updates: Record<string, string>,
  allowedPaths: readonly string[],
): EditorResult {
  parseJsonc(text);
  const allowed = new Set(allowedPaths);
  for (const path of Object.keys(updates)) {
    if (!allowed.has(path)) {
      throw new CliNativeConfigError(400, "config_field_unsupported", `field ${path} is unsupported`);
    }
  }

  let next = text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const [path, value] of Object.entries(updates)) {
    if (!controlFree(value)) {
      throw new CliNativeConfigError(400, "config_validation_failed", `field ${path} is invalid`);
    }
    const segments = path.split(".");
    const edits = modify(next, segments, value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol },
    });
    next = applyEdits(next, edits);
  }
  const parsed = parseJsonc(next);
  const root = parsed as { children?: Array<{ type: string; children?: unknown[] }> };
  let unknownFieldCount = 0;
  const topAllowed = new Set(allowedPaths.map((path) => path.split(".")[0]));
  for (const child of root.children ?? []) {
    if (child.type === "property") {
      const keyNode = (child.children?.[0] ?? null) as { value?: unknown } | null;
      const key = keyNode?.value;
      if (typeof key === "string" && !topAllowed.has(key)) unknownFieldCount += 1;
    }
  }
  return { text: next, unknownFieldCount };
}

export function readJsoncFields(
  text: string,
  paths: readonly string[],
): Record<string, string> {
  if (!text.trim()) return {};
  const parsed = parseJsonc(text);
  const values: Record<string, string> = {};
  for (const path of paths) {
    const node = findNodeAtLocation(parsed as Node, path.split("."));
    if (node && typeof node.value === "string" && node.value.trim()) {
      values[path] = node.value.trim();
    }
  }
  return values;
}

export function readTomlFields(text: string, paths: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  let tableStarted = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) tableStarted = true;
    if (tableStarted) continue;
    const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/);
    if (!match) continue;
    const key = match[1]!;
    if (!paths.includes(key)) continue;
    const split = splitTomlValue(match[2]!);
    let value = split.value.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    }
    if (value) values[key] = value;
  }
  return values;
}
