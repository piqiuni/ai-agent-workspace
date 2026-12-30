import { getUserSetting, setUserSetting } from "./db/userSettings.js";
import { stripInternalXmlWrappers } from "./sessions/titleSanitize.js";

export const CONVERSATION_NAMING_SETTINGS_KEY = "conversation_auto_naming_v1";

export type NamingPresetId =
  | "concise-intent"
  | "category-topic"
  | "workspace-topic"
  | "date-topic"
  | "custom";

export interface NamingPresetMeta {
  id: NamingPresetId;
  template: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export const BUILTIN_NAMING_PRESETS: readonly NamingPresetMeta[] = [
  {
    id: "concise-intent",
    template: "{topic}",
    labelZh: "精简意图",
    labelEn: "Concise intent",
    descZh: "去除寒暄与斜杠前缀，保留核心任务意图",
    descEn: "Strips filler and slash prefixes, keeping the core task intent",
  },
  {
    id: "category-topic",
    template: "[{type}] {topic}",
    labelZh: "类型 + 主题",
    labelEn: "Type + topic",
    descZh: "自动识别 Goal / Fix / Feat / Perf / Test / Docs 等前缀",
    descEn: "Auto-classifies Goal / Fix / Feat / Perf / Test / Docs prefixes",
  },
  {
    id: "workspace-topic",
    template: "{project} · {topic}",
    labelZh: "项目 + 主题",
    labelEn: "Project + topic",
    descZh: "带逻辑项目名或工作区目录名，跨项目更易分辨",
    descEn: "Prefixes logical project or workspace basename for quick scanning",
  },
  {
    id: "date-topic",
    template: "{date} · {topic}",
    labelZh: "日期 + 主题",
    labelEn: "Date + topic",
    descZh: "前缀 MM-DD 日期，便于按时间追溯",
    descEn: "Prefixes MM-DD date for chronological tracking",
  },
  {
    id: "custom",
    template: "[{type}] {project} · {topic}",
    labelZh: "自定义模板",
    labelEn: "Custom template",
    descZh: "支持 {type} {project} {workspace} {host} {provider} {date} {topic} {seq}",
    descEn: "Supports {type} {project} {workspace} {host} {provider} {date} {topic} {seq}",
  },
] as const;

export interface ConversationNamingRule {
  enabled: boolean;
  preset: NamingPresetId;
  template: string;
  customPrompt: string;
  referenceActiveSessions: boolean;
  preserveManualTitle: boolean;
  maxLength: number;
  modelEndpointId?: string | null;
  modelId?: string | null;
}

export interface ConversationNamingSettings {
  app: ConversationNamingRule;
  projects: Record<string, ConversationNamingRule>;
}

export const DEFAULT_NAMING_RULE: ConversationNamingRule = {
  enabled: true,
  preset: "concise-intent",
  template: "{topic}",
  customPrompt: "",
  referenceActiveSessions: true,
  preserveManualTitle: true,
  maxLength: 42,
  modelEndpointId: null,
  modelId: null,
};

export const DEFAULT_NAMING_SETTINGS: ConversationNamingSettings = {
  app: { ...DEFAULT_NAMING_RULE },
  projects: {},
};

const PRESET_MAP = new Map<NamingPresetId, NamingPresetMeta>(
  BUILTIN_NAMING_PRESETS.map((p) => [p.id, p]),
);

const VALID_PRESETS = new Set<NamingPresetId>(BUILTIN_NAMING_PRESETS.map((p) => p.id));

export function normalizeNamingRule(
  raw: unknown,
  fallback: ConversationNamingRule = DEFAULT_NAMING_RULE,
): ConversationNamingRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...fallback };
  }
  const obj = raw as Record<string, unknown>;
  const presetRaw = typeof obj.preset === "string" ? obj.preset : fallback.preset;
  const preset: NamingPresetId = VALID_PRESETS.has(presetRaw as NamingPresetId)
    ? (presetRaw as NamingPresetId)
    : fallback.preset;
  const presetTemplate = PRESET_MAP.get(preset)?.template ?? DEFAULT_NAMING_RULE.template;
  const rawTemplate =
    typeof obj.template === "string" ? obj.template.trim().slice(0, 120) : "";
  const template =
    preset === "custom" ? rawTemplate || fallback.template || "{topic}" : presetTemplate;
  const customPrompt =
    typeof obj.customPrompt === "string" ? obj.customPrompt.trim().slice(0, 400) : fallback.customPrompt;
  const maxLenNum = Number(obj.maxLength ?? fallback.maxLength);
  const maxLength = Number.isFinite(maxLenNum)
    ? Math.min(80, Math.max(16, Math.trunc(maxLenNum)))
    : fallback.maxLength;
  const modelEndpointId =
    typeof obj.modelEndpointId === "string"
      ? obj.modelEndpointId.trim().slice(0, 160) || null
      : obj.modelEndpointId === null
        ? null
        : fallback.modelEndpointId ?? null;
  const modelId =
    typeof obj.modelId === "string"
      ? obj.modelId.trim().slice(0, 160) || null
      : obj.modelId === null
        ? null
        : fallback.modelId ?? null;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : fallback.enabled,
    preset,
    template,
    customPrompt,
    referenceActiveSessions:
      typeof obj.referenceActiveSessions === "boolean"
        ? obj.referenceActiveSessions
        : fallback.referenceActiveSessions,
    preserveManualTitle:
      typeof obj.preserveManualTitle === "boolean"
        ? obj.preserveManualTitle
        : fallback.preserveManualTitle,
    maxLength,
    modelEndpointId: modelEndpointId && modelId ? modelEndpointId : null,
    modelId: modelEndpointId && modelId ? modelId : null,
  };
}

export function normalizeNamingSettings(raw: unknown): ConversationNamingSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { app: { ...DEFAULT_NAMING_RULE }, projects: {} };
  }
  const obj = raw as Record<string, unknown>;
  const app = normalizeNamingRule(obj.app, DEFAULT_NAMING_RULE);
  const projects: Record<string, ConversationNamingRule> = {};
  if (obj.projects && typeof obj.projects === "object" && !Array.isArray(obj.projects)) {
    for (const [projectId, value] of Object.entries(obj.projects as Record<string, unknown>)) {
      const cleanId = projectId.trim().slice(0, 120);
      if (!cleanId || value == null) continue;
      projects[cleanId] = normalizeNamingRule(value, app);
    }
  }
  return { app, projects };
}

export function getConversationNamingSettings(userId: string): ConversationNamingSettings {
  const raw = getUserSetting(userId, CONVERSATION_NAMING_SETTINGS_KEY);
  if (!raw) return { app: { ...DEFAULT_NAMING_RULE }, projects: {} };
  try {
    return normalizeNamingSettings(JSON.parse(raw));
  } catch {
    return { app: { ...DEFAULT_NAMING_RULE }, projects: {} };
  }
}

export function saveConversationNamingSettings(
  userId: string,
  raw: unknown,
): ConversationNamingSettings {
  const normalized = normalizeNamingSettings(raw);
  setUserSetting(userId, CONVERSATION_NAMING_SETTINGS_KEY, JSON.stringify(normalized));
  return normalized;
}

export function resolveEffectiveNamingRule(
  settings: ConversationNamingSettings,
  projectId?: string | null,
): { rule: ConversationNamingRule; ruleSource: "app" | "project" } {
  const key = typeof projectId === "string" ? projectId.trim() : "";
  if (key && settings.projects[key]) {
    return { rule: settings.projects[key]!, ruleSource: "project" };
  }
  return { rule: settings.app, ruleSource: "app" };
}

function classifyIntentType(text: string): string {
  const lower = text.toLowerCase();
  if (/^\/goal\b/i.test(text.trim())) return "Goal";
  if (/\b(fix|bug|error|crash|regression|timeout|broken|fail)\b|修复|报错|缺陷|崩溃|卡顿|排查|闪退/.test(lower)) {
    return "Fix";
  }
  if (/\b(perf|optimi[sz]e|memory|cpu|latency|leak|slow)\b|性能|内存|泄漏|卡顿|提速|优化/.test(lower)) {
    return "Perf";
  }
  if (/\b(refactor|clean ?up|decouple|rename|extract)\b|重构|拆分|清理/.test(lower)) {
    return "Refactor";
  }
  if (/\b(test|spec|coverage|e2e|smoke)\b|测试|回归|单测/.test(lower)) {
    return "Test";
  }
  if (/\b(doc|readme|adr|spec|comment)\b|文档|说明|注释/.test(lower)) {
    return "Docs";
  }
  if (/\b(review|audit|check|inspect)\b|审核|审查|核查|对比/.test(lower)) {
    return "Review";
  }
  if (/\b(add|feat|implement|create|build|support|new)\b|新增|实现|添加|支持|开发|设计/.test(lower)) {
    return "Feat";
  }
  return "Ask";
}

function extractCleanTopic(prompt: string): string {
  let text = stripInternalXmlWrappers(prompt);
  text = text
    .replace(/^\/(?:goal|plan|btw|review|fix)\b\s*/i, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0) ?? "";
  // Strip polite openers in both Chinese and English
  text = text
    .replace(/^(?:请问|请帮我|麻烦帮我|帮我|帮忙|看一下|看看|请)\s*/g, "")
    .replace(/^(?:please\s+)?(?:help\s+me\s+(?:to\s+)?|can\s+you\s+|could\s+you\s+|let'?s\s+)/i, "")
    .replace(/[。.!！?？;；]+$/, "")
    .trim();
  return text || "New conversation";
}

function tokenizeForSimilarity(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ").trim();
  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    if (/[\u4e00-\u9fa5]/.test(part) && part.length > 2) {
      for (let i = 0; i < part.length - 1; i += 1) tokens.add(part.slice(i, i + 2));
    } else {
      tokens.add(part);
    }
  }
  return tokens;
}

function jaccardSimilarity(a: string, b: string): number {
  const sa = tokenizeForSimilarity(a);
  const sb = tokenizeForSimilarity(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const token of sa) {
    if (sb.has(token)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function extractDisambiguator(prompt: string, hostName: string): string | null {
  const issue = prompt.match(/#\d{1,6}/)?.[0];
  if (issue) return issue;
  const file = prompt.match(/\b[\w-]+\.(?:ts|tsx|js|mjs|rs|py|css|json|md)\b/i)?.[0];
  if (file) return file;
  const host = hostName.trim();
  if (host) return host;
  return null;
}

function formatDateMmDd(nowMs: number): string {
  const d = new Date(nowMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

function applyCustomPromptDirectives(title: string, customPrompt: string): string {
  if (!customPrompt) return title;
  let out = title;
  const prefixMatch = customPrompt.match(/(?:prefix|前缀)\s*[:=：]\s*([^\n,;]+)/i);
  if (prefixMatch?.[1]) {
    const prefix = prefixMatch[1].trim();
    if (prefix && !out.startsWith(prefix)) out = `${prefix}${out}`;
  }
  if (/uppercase|大写/i.test(customPrompt)) out = out.toUpperCase();
  if (/lowercase|小写/i.test(customPrompt)) out = out.toLowerCase();
  return out;
}

function truncateTitle(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(8, maxLength - 1)).trim()}…`;
}

export interface AutoNameInput {
  prompt: string;
  rule: ConversationNamingRule;
  ruleSource?: "app" | "project";
  projectName?: string | null;
  workspaceName?: string | null;
  hostName?: string | null;
  provider?: string | null;
  activeSiblingTitles?: readonly string[];
  now?: number;
}

export interface AutoNameResult {
  title: string;
  ruleSource: "app" | "project";
  preset: NamingPresetId;
  matchedType: string;
  referencedActiveTitles: string[];
  deduplicated: boolean;
}

export function generateAutoConversationTitle(input: AutoNameInput): AutoNameResult {
  const now = input.now ?? Date.now();
  const matchedType = classifyIntentType(input.prompt);
  const topic = extractCleanTopic(input.prompt);
  const project = (input.projectName ?? "").trim() || (input.workspaceName ?? "").trim() || "General";
  const workspace = (input.workspaceName ?? "").trim() || project;
  const host = (input.hostName ?? "").trim() || "local";
  const provider = (input.provider ?? "").trim().toUpperCase() || "AGENT";
  const date = formatDateMmDd(now);
  const siblings = (input.activeSiblingTitles ?? [])
    .map((entry) => entry.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const template = input.rule.template || PRESET_MAP.get(input.rule.preset)?.template || "{topic}";
  const render = (seq: string) =>
    template
      .replaceAll("{type}", matchedType)
      .replaceAll("{project}", project)
      .replaceAll("{workspace}", workspace)
      .replaceAll("{host}", host)
      .replaceAll("{provider}", provider)
      .replaceAll("{date}", date)
      .replaceAll("{topic}", topic)
      .replaceAll("{seq}", seq)
      .replace(/\s*·\s*·\s*/g, " · ")
      .replace(/^\s*·\s*|\s*·\s*$/g, "")
      .replace(/\s+/g, " ")
      .trim();

  let candidate = applyCustomPromptDirectives(render(""), input.rule.customPrompt);
  candidate = truncateTitle(candidate || topic, input.rule.maxLength);

  let deduplicated = false;
  const referencedActiveTitles: string[] = [];
  if (input.rule.referenceActiveSessions && siblings.length > 0) {
    const colliding = siblings.filter((existing) => {
      const a = existing.toLowerCase();
      const b = candidate.toLowerCase();
      return a === b || jaccardSimilarity(existing, candidate) >= 0.82;
    });
    if (colliding.length > 0) {
      referencedActiveTitles.push(...colliding.slice(0, 5));
      deduplicated = true;
      const hint = extractDisambiguator(input.prompt, input.hostName ?? "");
      if (hint && !candidate.toLowerCase().includes(hint.toLowerCase())) {
        const withHint = truncateTitle(`${candidate} (${hint})`, input.rule.maxLength);
        const stillHits = siblings.some((s) => s.toLowerCase() === withHint.toLowerCase());
        if (!stillHits) {
          candidate = withHint;
        }
      }
      if (siblings.some((s) => s.toLowerCase() === candidate.toLowerCase())) {
        let seq = 2;
        while (seq <= 99) {
          const numbered = template.includes("{seq}")
            ? truncateTitle(
                applyCustomPromptDirectives(render(`#${seq}`), input.rule.customPrompt),
                input.rule.maxLength,
              )
            : truncateTitle(`${candidate} #${seq}`, input.rule.maxLength);
          if (!siblings.some((s) => s.toLowerCase() === numbered.toLowerCase())) {
            candidate = numbered;
            break;
          }
          seq += 1;
        }
      }
    }
  }

  return {
    title: candidate,
    ruleSource: input.ruleSource ?? "app",
    preset: input.rule.preset,
    matchedType,
    referencedActiveTitles,
    deduplicated,
  };
}
