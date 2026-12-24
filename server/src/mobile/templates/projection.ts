import { createHash } from "node:crypto";
import { pluginEnabled } from "../../plugins/control.js";
import type { PluginManifestSummary } from "../../plugins/types.js";
import { sanitizeMobileTemplateText } from "./sanitizer.js";
import {
  MOBILE_TEMPLATES_MAX_CONTROL_BYTES,
  MOBILE_TEMPLATES_MAX_ITEMS,
  MobileTemplatesProjectionError,
  type MobilePromptTemplate,
  type MobileTemplateProvider,
  type MobileTemplatesListResult,
} from "./types.js";

const TEMPLATE_ID_DOMAIN = "sovrel-mobile-template-id-v1\0";
const DEFAULT_MAX_REPLY_TO_BYTES = 160;
const MAX_TITLE_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_CATEGORY_LENGTH = 80;
const MAX_PROMPT_LENGTH = 20_000;

export interface MobileTemplatesProjectionOptions {
  readonly maxControlBytes?: number;
  readonly requestId?: string;
}

function opaqueTemplateId(pluginId: string, templateId: string): string {
  const digest = createHash("sha256")
    .update(TEMPLATE_ID_DOMAIN, "utf8")
    .update(pluginId, "utf8")
    .update("\0", "utf8")
    .update(templateId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `tpl-${digest}`;
}

function mapTargetProvider(raw: unknown): MobileTemplateProvider | null {
  if (raw === undefined || raw === null || raw === "any") return "any";
  if (raw === "codex") return "codex";
  if (raw === "claude" || raw === "claude-code") return "claude";
  if (raw === "agy") return "agy";
  return null;
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function normalizeText(
  raw: unknown,
  max: number,
  multiline: boolean,
): string | null {
  if (typeof raw !== "string" || raw.length > max * 8 || hasLoneSurrogate(raw)) {
    return null;
  }
  const sanitized = sanitizeMobileTemplateText(raw);
  if (hasLoneSurrogate(sanitized)) return null;
  const normalized = multiline
    ? sanitized.replace(/[ \u00a0]+$/gm, "").trim()
    : sanitized.replace(/\s+/g, " ").trim();
  if (normalized.length === 0 || normalized.length > max) return null;
  return normalized;
}

function normalizeOptionalText(
  raw: unknown,
  max: number,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string" || raw.length > max * 8 || hasLoneSurrogate(raw)) {
    return { ok: false };
  }
  if (raw.trim().length === 0) return { ok: true, value: null };
  const sanitized = sanitizeMobileTemplateText(raw);
  if (hasLoneSurrogate(sanitized)) return { ok: false };
  const normalized = sanitized.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return { ok: true, value: null };
  if (normalized.length > max) return { ok: false };
  return { ok: true, value: normalized };
}

function compareTemplates(
  left: MobilePromptTemplate,
  right: MobilePromptTemplate,
): number {
  const titleA = left.title.toLowerCase();
  const titleB = right.title.toLowerCase();
  if (titleA < titleB) return -1;
  if (titleA > titleB) return 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function envelopeBytes(
  replyTo: string,
  result: MobileTemplatesListResult,
): number {
  return Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo,
      ok: true,
      result,
    }),
    "utf8",
  );
}

function largestFittingCount(
  length: number,
  fits: (count: number) => boolean,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

function projectSingleTemplate(
  pluginId: string,
  raw: unknown,
): MobilePromptTemplate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.id !== "string" || entry.id.trim().length === 0) return null;
  const targetProvider = mapTargetProvider(entry.targetProvider);
  if (targetProvider === null) return null;
  const title = normalizeText(entry.title, MAX_TITLE_LENGTH, false);
  const description = normalizeOptionalText(entry.description, MAX_DESCRIPTION_LENGTH);
  const category = normalizeOptionalText(entry.category, MAX_CATEGORY_LENGTH);
  const prompt = normalizeText(entry.prompt, MAX_PROMPT_LENGTH, true);
  if (!title || !description.ok || !category.ok || !prompt) return null;
  return Object.freeze({
    id: opaqueTemplateId(pluginId, entry.id),
    title,
    description: description.value,
    category: category.value,
    prompt,
    targetProvider,
  });
}

export function projectMobileTemplates(
  plugins: readonly PluginManifestSummary[],
  preferences: Record<string, boolean>,
  options: MobileTemplatesProjectionOptions = {},
): MobileTemplatesListResult {
  const requestedBudget = options.maxControlBytes ?? MOBILE_TEMPLATES_MAX_CONTROL_BYTES;
  if (!Number.isSafeInteger(requestedBudget) || requestedBudget <= 0) {
    throw new MobileTemplatesProjectionError();
  }
  const maxControlBytes = Math.min(requestedBudget, MOBILE_TEMPLATES_MAX_CONTROL_BYTES);
  const replyTo = options.requestId ?? "x".repeat(DEFAULT_MAX_REPLY_TO_BYTES);

  const projected: MobilePromptTemplate[] = [];
  const seenIds = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== "string" || plugin.id.length === 0) continue;
    if (!pluginEnabled(preferences, plugin.id)) continue;
    if (!Array.isArray(plugin.capabilities) || !plugin.capabilities.includes("prompt-templates")) {
      continue;
    }
    if (!Array.isArray(plugin.promptTemplates)) continue;
    for (const rawTemplate of plugin.promptTemplates) {
      const candidate = projectSingleTemplate(plugin.id, rawTemplate);
      if (!candidate) continue;
      if (seenIds.has(candidate.id)) continue;
      seenIds.add(candidate.id);
      projected.push(candidate);
    }
  }

  projected.sort(compareTemplates);
  let truncated = projected.length > MOBILE_TEMPLATES_MAX_ITEMS;
  let bounded: readonly MobilePromptTemplate[] = truncated
    ? projected.slice(0, MOBILE_TEMPLATES_MAX_ITEMS)
    : projected;

  if (envelopeBytes(replyTo, { templates: bounded, truncated }) > maxControlBytes) {
    if (envelopeBytes(replyTo, { templates: [], truncated: true }) > maxControlBytes) {
      throw new MobileTemplatesProjectionError();
    }
    const count = largestFittingCount(
      bounded.length,
      (candidate) =>
        envelopeBytes(replyTo, {
          templates: bounded.slice(0, candidate),
          truncated: true,
        }) <= maxControlBytes,
    );
    bounded = bounded.slice(0, count);
    truncated = true;
  }

  return Object.freeze({
    templates: Object.freeze(bounded),
    truncated,
  });
}
