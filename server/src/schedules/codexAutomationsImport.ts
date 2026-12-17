import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { inImmediateTransaction } from "../db/core.js";
import {
  createScheduledTask,
  findScheduledTaskBySourceRef,
  updateScheduledTask,
  type HostRow,
  type ScheduledTaskRow,
} from "../db.js";
import { runRemoteAsync } from "../rpc/host-remote-exec.js";
import { computeNextRunAt, parseRruleExpression } from "./cron.js";

export interface CodexAutomationCandidate {
  id: string;
  folderName: string;
  name: string;
  prompt: string;
  rrule: string;
  kind: string;
  status: string;
  model: string | null;
  effort: string | null;
  cwds: string[];
  targetThreadId: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  alreadyImported: boolean;
  importedScheduleId: string | null;
  importedEnabled: boolean | null;
}

export interface ImportCodexAutomationsResult {
  imported: number;
  updated: number;
  skipped: number;
  items: Array<{
    automationId: string;
    action: "created" | "updated" | "skipped";
    reason?: string;
    schedule: ScheduledTaskRow | null;
  }>;
}

type AutomationSource = Omit<CodexAutomationCandidate, "alreadyImported" | "importedScheduleId" | "importedEnabled">;

function unescapeTomlBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1]!;
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

function skipTomlWhitespaceAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
    } else if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i += 1;
    } else {
      break;
    }
  }
  return i;
}

function readTomlValue(src: string, start: number): { value: unknown; next: number } {
  const i = skipTomlWhitespaceAndComments(src, start);
  if (i >= src.length) return { value: "", next: i };
  const ch = src[i]!;

  if (src.startsWith('"""', i)) {
    const end = src.indexOf('"""', i + 3);
    if (end !== -1) {
      const slice = src.slice(i + 3, end).replace(/^\r?\n/, "");
      return { value: unescapeTomlBasicString(slice), next: end + 3 };
    }
  }
  if (src.startsWith("'''", i)) {
    const end = src.indexOf("'''", i + 3);
    if (end !== -1) {
      const slice = src.slice(i + 3, end).replace(/^\r?\n/, "");
      return { value: slice, next: end + 3 };
    }
  }
  if (ch === '"') {
    let cur = i + 1;
    let raw = "";
    while (cur < src.length) {
      const c = src[cur]!;
      if (c === "\\") {
        raw += src.slice(cur, cur + 2);
        cur += 2;
        continue;
      }
      if (c === '"') {
        return { value: unescapeTomlBasicString(raw), next: cur + 1 };
      }
      raw += c;
      cur += 1;
    }
    return { value: unescapeTomlBasicString(raw), next: cur };
  }
  if (ch === "'") {
    const end = src.indexOf("'", i + 1);
    if (end !== -1) {
      return { value: src.slice(i + 1, end), next: end + 1 };
    }
    return { value: src.slice(i + 1), next: src.length };
  }
  if (ch === "[") {
    let cur = i + 1;
    const arr: unknown[] = [];
    while (cur < src.length) {
      cur = skipTomlWhitespaceAndComments(src, cur);
      if (cur >= src.length) break;
      if (src[cur] === "]") {
        cur += 1;
        break;
      }
      const item = readTomlValue(src, cur);
      arr.push(item.value);
      cur = skipTomlWhitespaceAndComments(src, item.next);
      if (src[cur] === ",") cur += 1;
    }
    return { value: arr, next: cur };
  }
  if (ch === "{") {
    let cur = i + 1;
    let depth = 1;
    while (cur < src.length && depth > 0) {
      if (src[cur] === '"') {
        const inner = readTomlValue(src, cur);
        cur = inner.next;
        continue;
      }
      if (src[cur] === "{") depth += 1;
      else if (src[cur] === "}") depth -= 1;
      cur += 1;
    }
    return { value: {}, next: cur };
  }

  let cur = i;
  while (cur < src.length && src[cur] !== "\n" && src[cur] !== "\r" && src[cur] !== "#") {
    cur += 1;
  }
  const bare = src.slice(i, cur).trim();
  if (bare === "true") return { value: true, next: cur };
  if (bare === "false") return { value: false, next: cur };
  if (/^-?\d+$/.test(bare)) return { value: Number(bare), next: cur };
  return { value: bare, next: cur };
}

export function parseCodexAutomationToml(
  tomlText: string,
  folderName: string,
): AutomationSource | null {
  const fields: Record<string, unknown> = {};
  let cursor = 0;
  while (cursor < tomlText.length) {
    cursor = skipTomlWhitespaceAndComments(tomlText, cursor);
    if (cursor >= tomlText.length) break;
    if (tomlText[cursor] === "[") {
      while (cursor < tomlText.length && tomlText[cursor] !== "\n") cursor += 1;
      continue;
    }
    let keyEnd = cursor;
    while (
      keyEnd < tomlText.length &&
      tomlText[keyEnd] !== "=" &&
      tomlText[keyEnd] !== "\n"
    ) {
      keyEnd += 1;
    }
    if (keyEnd >= tomlText.length || tomlText[keyEnd] !== "=") {
      cursor = keyEnd + 1;
      continue;
    }
    const key = tomlText.slice(cursor, keyEnd).trim().replace(/^["']|["']$/g, "");
    const { value, next } = readTomlValue(tomlText, keyEnd + 1);
    if (key) fields[key] = value;
    cursor = next;
  }

  const prompt = typeof fields.prompt === "string" ? fields.prompt.trim() : "";
  const rrule = typeof fields.rrule === "string" ? fields.rrule.trim() : "";
  if (!prompt || !rrule) return null;

  const id = (typeof fields.id === "string" ? fields.id.trim() : "") || folderName;
  const name = (typeof fields.name === "string" ? fields.name.trim() : "") || id;
  const cwds = Array.isArray(fields.cwds)
    ? fields.cwds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  const createdAt = typeof fields.created_at === "number" && Number.isFinite(fields.created_at)
    ? fields.created_at
    : null;
  const updatedAt = typeof fields.updated_at === "number" && Number.isFinite(fields.updated_at)
    ? fields.updated_at
    : null;

  return {
    id,
    folderName,
    name,
    prompt,
    rrule,
    kind: typeof fields.kind === "string" && fields.kind.trim() ? fields.kind.trim() : "cron",
    status: typeof fields.status === "string" && fields.status.trim()
      ? fields.status.trim().toUpperCase()
      : "PAUSED",
    model: typeof fields.model === "string" && fields.model.trim() ? fields.model.trim() : null,
    effort:
      typeof fields.reasoning_effort === "string" && fields.reasoning_effort.trim()
        ? fields.reasoning_effort.trim()
        : null,
    cwds,
    targetThreadId:
      typeof fields.target_thread_id === "string" && fields.target_thread_id.trim()
        ? fields.target_thread_id.trim()
        : null,
    createdAt,
    updatedAt,
  };
}

export function defaultCodexAutomationsDir(): string {
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome) return path.join(codexHome, "automations");
  return path.join(os.homedir(), ".codex", "automations");
}

function readLocalCodexAutomationFiles(rootDir: string): Array<{ folderName: string; toml: string }> {
  if (!fs.existsSync(rootDir)) return [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const results: Array<{ folderName: string; toml: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const tomlPath = path.join(rootDir, entry.name, "automation.toml");
    if (!fs.existsSync(tomlPath)) continue;
    try {
      results.push({ folderName: entry.name, toml: fs.readFileSync(tomlPath, "utf8") });
    } catch {
      /* ignore unreadable folder */
    }
  }
  return results;
}

async function readRemoteCodexAutomationFiles(
  host: HostRow,
): Promise<Array<{ folderName: string; toml: string }>> {
  if (host.config.kind !== "ssh") return [];
  const pyScript = [
    "import glob, json, os",
    "base = os.path.expanduser('~/.codex/automations')",
    "items = []",
    "for p in sorted(glob.glob(os.path.join(base, '*', 'automation.toml'))):",
    "  try:",
    "    with open(p, 'r', encoding='utf-8') as f:",
    "      items.append({'folderName': os.path.basename(os.path.dirname(p)), 'toml': f.read()})",
    "  except Exception:",
    "    pass",
    "print(json.dumps(items))",
  ].join("\n");
  const encoded = Buffer.from(pyScript, "utf8").toString("base64");
  const shCmd = `command -v python3 >/dev/null 2>&1 && python3 -c "import base64; exec(base64.b64decode('${encoded}').decode('utf-8'))" || echo '[]'`;
  const result = await runRemoteAsync(host.config, ["sh", "-c", shCmd], 15_000, 10);
  if (result.code !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is { folderName: string; toml: string } =>
        Boolean(item) &&
        typeof (item as { folderName?: unknown }).folderName === "string" &&
        typeof (item as { toml?: unknown }).toml === "string",
    );
  } catch {
    return [];
  }
}

async function readSources(
  host: HostRow,
  options?: { rootDir?: string },
): Promise<AutomationSource[]> {
  const rawFiles =
    options?.rootDir !== undefined
      ? readLocalCodexAutomationFiles(options.rootDir)
      : host.config.kind === "local"
        ? readLocalCodexAutomationFiles(defaultCodexAutomationsDir())
        : host.config.kind === "ssh"
          ? await readRemoteCodexAutomationFiles(host)
          : [];

  return rawFiles.map(file => parseCodexAutomationToml(file.toml, file.folderName))
    .filter((item): item is AutomationSource => item !== null)
    .sort((a, b) => a.folderName.localeCompare(b.folderName));
}

function snapshot(userId: string, hostId: string, sources: AutomationSource[]) {
  const version = crypto.createHash("sha256").update(JSON.stringify([userId, hostId, sources]));
  const items = sources.map(source => {
    const existing = findScheduledTaskBySourceRef(userId, "codex-import", `${hostId}:${source.id}`);
    version.update(JSON.stringify(existing));
    return {
      ...source,
      alreadyImported: Boolean(existing),
      importedScheduleId: existing?.id ?? null,
      importedEnabled: existing?.enabled ?? null,
    };
  });
  return { hostId, previewVersion: version.digest("hex"), items };
}

export async function previewCodexAutomations(userId: string, host: HostRow, options?: { rootDir?: string }) {
  return snapshot(userId, host.id, await readSources(host, options));
}

export async function discoverCodexAutomations(userId: string, host: HostRow, options?: { rootDir?: string }) {
  return (await previewCodexAutomations(userId, host, options)).items;
}

function resolveImportedCwd(cwds: string[], hostKind: string): string {
  const first = cwds.find((c) => c.trim().length > 0)?.trim() ?? "";
  if (!first) return "";
  if (first === "~" || first.startsWith("~/") || first.startsWith("~\\")) {
    if (hostKind === "local") {
      const rest = first.slice(1).replace(/^[/\\]/, "");
      return rest ? path.join(os.homedir(), rest) : os.homedir();
    }
    return "";
  }
  return first;
}

export async function importCodexAutomations(
  userId: string,
  host: HostRow,
  options: { ids: string[]; previewVersion: string; rootDir?: string; enabledOverride?: boolean },
): Promise<ImportCodexAutomationsResult> {
  if (!Array.isArray(options?.ids) || options.ids.length === 0 ||
      options.ids.some(id => typeof id !== "string" || !id.trim()) ||
      typeof options.previewVersion !== "string" || !options.previewVersion.trim()) {
    throw Object.assign(new Error("Select automations from a current preview"), { status: 400, code: "validation_failed" });
  }
  const selected = new Set(options.ids);
  const sources = await readSources(host, options);
  // Never wait for local or remote file I/O while holding the write lock.
  return inImmediateTransaction(() => {
    const preview = snapshot(userId, host.id, sources);
    const matches = preview.items.filter(item => selected.has(item.id));
    if (preview.previewVersion !== options.previewVersion || matches.length !== selected.size ||
        new Set(matches.map(item => item.id)).size !== selected.size) {
      throw Object.assign(new Error("Automation preview is stale or ambiguous"), { status: 409, code: "stale_preview" });
    }
    return applyImport(userId, host, matches, options.enabledOverride);
  });
}

function applyImport(
  userId: string, host: HostRow, candidates: CodexAutomationCandidate[], enabledOverride?: boolean,
): ImportCodexAutomationsResult {
  const result: ImportCodexAutomationsResult = {
    imported: 0,
    updated: 0,
    skipped: 0,
    items: [],
  };

  for (const candidate of candidates) {
    try {
      parseRruleExpression(candidate.rrule);
    } catch (error) {
      result.skipped += 1;
      result.items.push({
        automationId: candidate.id,
        action: "skipped",
        reason: error instanceof Error ? error.message : "Unsupported RRULE",
        schedule: null,
      });
      continue;
    }

    const cwd = resolveImportedCwd(candidate.cwds, host.config.kind);
    const sourceRef = `${host.id}:${candidate.id}`;
    const existing = findScheduledTaskBySourceRef(userId, "codex-import", sourceRef);
    const enabled = existing?.enabled ?? enabledOverride ?? (candidate.status === "ACTIVE");
    const nextRunAt = enabled
      ? computeNextRunAt("rrule", candidate.rrule, Date.now(), existing?.timezone ?? "local")
      : null;

    if (existing) {
      const updated = updateScheduledTask(userId, existing.id, {
        name: candidate.name,
        cwd,
        prompt: candidate.prompt,
        model: candidate.model,
        effort: candidate.effort,
        scheduleKind: "rrule",
        scheduleExpr: candidate.rrule,
        enabled: existing.enabled,
        nextRunAt,
      });
      result.updated += 1;
      result.items.push({
        automationId: candidate.id,
        action: "updated",
        schedule: updated,
      });
      continue;
    }

    const created = createScheduledTask({
      userId,
      name: candidate.name,
      hostId: host.id,
      provider: "codex",
      cwd,
      prompt: candidate.prompt,
      model: candidate.model,
      effort: candidate.effort,
      permission: "default",
      scheduleKind: "rrule",
      scheduleExpr: candidate.rrule,
      timezone: "local",
      enabled,
      source: "codex-import",
      sourceRef,
      nextRunAt,
    });
    result.imported += 1;
    result.items.push({
      automationId: candidate.id,
      action: "created",
      schedule: created,
    });
  }

  return result;
}
