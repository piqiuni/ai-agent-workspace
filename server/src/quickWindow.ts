import fs from "node:fs";
import path from "node:path";
import type { ProviderId } from "./contracts.js";
import { PROVIDER_IDS } from "./contracts.js";
import { getUserSetting, setUserSetting } from "./db.js";
import { env } from "./env.js";

export type QuickWindowMode = "temporary" | "project";
export type QuickWindowReopenBehavior = "new-session" | "resume-recent";

export interface QuickWindowProjectRef {
  hostId: string;
  logicalProjectId: string | null;
  workspaceId: string | null;
  cwd: string | null;
}

export interface QuickWindowSettings {
  enabled: boolean;
  shortcut: string;
  defaultMode: QuickWindowMode;
  defaultProject: QuickWindowProjectRef | null;
  defaultProvider: "auto" | ProviderId;
  alwaysOnTop: boolean;
  hideOnBlurWhenUnpinned: boolean;
  startCompact: boolean;
  rememberBounds: boolean;
  reopenBehavior: QuickWindowReopenBehavior;
  autoNewMinutes: number;
  retentionDays: number;
}

export const QUICK_WINDOW_SETTINGS_KEY = "quick_window_settings";

export const DEFAULT_QUICK_WINDOW_SETTINGS: QuickWindowSettings = {
  enabled: true,
  shortcut: "Ctrl+Shift+Space",
  defaultMode: "temporary",
  defaultProject: null,
  defaultProvider: "auto",
  alwaysOnTop: true,
  hideOnBlurWhenUnpinned: true,
  startCompact: true,
  rememberBounds: true,
  reopenBehavior: "new-session",
  autoNewMinutes: 30,
  retentionDays: 30,
};

function sanitizeString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function sanitizeNullableString(value: unknown, maxLen: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return cleaned ? cleaned.slice(0, maxLen) : null;
}

function sanitizeProjectRef(raw: unknown): QuickWindowProjectRef | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const hostId = sanitizeNullableString(obj.hostId, 128);
  if (!hostId) return null;
  return {
    hostId,
    logicalProjectId: sanitizeNullableString(obj.logicalProjectId, 128),
    workspaceId: sanitizeNullableString(obj.workspaceId, 128),
    cwd: sanitizeNullableString(obj.cwd, 1024),
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

export function normalizeQuickWindowSettings(
  raw: unknown,
  base: QuickWindowSettings = DEFAULT_QUICK_WINDOW_SETTINGS,
): QuickWindowSettings {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const defaultMode: QuickWindowMode =
    obj.defaultMode === "project" || obj.defaultMode === "temporary"
      ? obj.defaultMode
      : base.defaultMode;
  const defaultProvider: "auto" | ProviderId =
    obj.defaultProvider === "auto" ||
    (typeof obj.defaultProvider === "string" &&
      PROVIDER_IDS.includes(obj.defaultProvider as ProviderId))
      ? (obj.defaultProvider as "auto" | ProviderId)
      : base.defaultProvider;
  const reopenBehavior: QuickWindowReopenBehavior =
    obj.reopenBehavior === "resume-recent" || obj.reopenBehavior === "new-session"
      ? obj.reopenBehavior
      : base.reopenBehavior;

  const defaultProject =
    obj.defaultProject === null
      ? null
      : obj.defaultProject !== undefined
        ? sanitizeProjectRef(obj.defaultProject)
        : base.defaultProject;

  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : base.enabled,
    shortcut: sanitizeString(obj.shortcut, base.shortcut, 64),
    defaultMode,
    defaultProject,
    defaultProvider,
    alwaysOnTop: typeof obj.alwaysOnTop === "boolean" ? obj.alwaysOnTop : base.alwaysOnTop,
    hideOnBlurWhenUnpinned:
      typeof obj.hideOnBlurWhenUnpinned === "boolean"
        ? obj.hideOnBlurWhenUnpinned
        : base.hideOnBlurWhenUnpinned,
    startCompact:
      typeof obj.startCompact === "boolean" ? obj.startCompact : base.startCompact,
    rememberBounds:
      typeof obj.rememberBounds === "boolean" ? obj.rememberBounds : base.rememberBounds,
    reopenBehavior,
    autoNewMinutes: clampInt(obj.autoNewMinutes, base.autoNewMinutes, 0, 1440),
    retentionDays: clampInt(obj.retentionDays, base.retentionDays, 0, 365),
  };
}

export function getUserQuickWindowSettings(userId: string): QuickWindowSettings {
  const raw = getUserSetting(userId, QUICK_WINDOW_SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_QUICK_WINDOW_SETTINGS };
  try {
    return normalizeQuickWindowSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_QUICK_WINDOW_SETTINGS };
  }
}

export function setUserQuickWindowSettings(
  userId: string,
  patch: unknown,
): QuickWindowSettings {
  const current = getUserQuickWindowSettings(userId);
  const next = normalizeQuickWindowSettings(patch, current);
  setUserSetting(userId, QUICK_WINDOW_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/**
 * Ensures an isolated per-user scratch working directory under `CODEX_HUB_DATA`
 * so temporary Quick Window chats never touch business repositories.
 */
export function ensureQuickWindowScratchDir(userId: string): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "user";
  const scratchRoot = path.join(env.dataDir, "quick-scratch", safeUser);
  fs.mkdirSync(scratchRoot, { recursive: true });
  return fs.realpathSync(scratchRoot);
}
