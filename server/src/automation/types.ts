export const AUTOMATION_MENTION_KINDS = ["browser", "tab", "window", "screen"] as const;
export type AutomationMentionKind = (typeof AUTOMATION_MENTION_KINDS)[number];

export const AUTOMATION_ACTION_KINDS = [
  "navigate",
  "click",
  "type",
  "press_key",
  "scroll",
  "focus_window",
] as const;
export type AutomationActionKind = (typeof AUTOMATION_ACTION_KINDS)[number];

export const DESKTOP_BRIDGE_MODES = ["disabled", "read-only", "approval-gated"] as const;
export type DesktopBridgeMode = (typeof DESKTOP_BRIDGE_MODES)[number];

export const AUTOMATION_APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "consumed",
  "expired",
] as const;
export type AutomationApprovalStatus = (typeof AUTOMATION_APPROVAL_STATUSES)[number];

export const DEFAULT_CDP_ENDPOINT = "http://127.0.0.1:9222";
export const MAX_ALLOWED_HOSTS = 64;
export const MAX_CDP_RESPONSE_BYTES = 512 * 1024;
export const MAX_CDP_TABS = 50;
export const MAX_AX_NODES = 120;
export const MAX_AX_DEPTH = 6;
export const MAX_SNAPSHOT_TEXT_CHARS = 8_000;
export const MAX_SCREENSHOT_BYTES = 384 * 1024;
export const MAX_SCREENSHOT_BASE64_CHARS = 512 * 1024;
export const MAX_DESKTOP_WINDOWS = 40;
export const MAX_DESKTOP_SCREENS = 8;
export const MAX_CONTEXT_ITEMS = 6;
export const MAX_ITEM_TEXT_CHARS = 3_000;
export const MAX_CONTEXT_TOTAL_CHARS = 12_000;
export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 4_000;

export interface AutomationPolicy {
  readOnlyEnabled: boolean;
  allowScreenshots: boolean;
  actionsEnabled: boolean;
  requireApproval: boolean;
  cdpEndpoint: string;
  desktopBridgeMode: DesktopBridgeMode;
  allowedUrlHosts: string[];
  allowedActionKinds: AutomationActionKind[];
  updatedAt: number;
}

export interface AutomationPolicyUpdate {
  readOnlyEnabled?: unknown;
  allowScreenshots?: unknown;
  actionsEnabled?: unknown;
  requireApproval?: unknown;
  cdpEndpoint?: unknown;
  desktopBridgeMode?: unknown;
  allowedUrlHosts?: unknown;
  allowedActionKinds?: unknown;
}

export interface BrowserTabSummary {
  id: string;
  title: string;
  url: string;
  type: string;
  attached: boolean;
}

export interface ScreenshotPayload {
  mime: "image/png" | "image/jpeg";
  base64: string;
  bytes: number;
}

export interface BrowserTabSnapshot {
  id: string;
  title: string;
  url: string;
  axText: string;
  nodeCount: number;
  truncated: boolean;
  screenshot: ScreenshotPayload | null;
}

export interface DesktopWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowSummary {
  id: string;
  title: string;
  appName: string;
  bounds: DesktopWindowBounds | null;
  isActive: boolean;
}

export interface DesktopScreenSummary {
  id: string;
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface DesktopAdapterStatus {
  available: boolean;
  backend: "slipwing" | "fallback" | "disabled";
  platform: string;
  reason: string | null;
}

export interface DesktopSnapshotResult {
  id: string;
  title: string;
  text: string;
  truncated: boolean;
  screenshot: ScreenshotPayload | null;
  source: "slipwing" | "fallback";
}

export interface AutomationStatusResponse {
  cdp: {
    endpoint: string;
    available: boolean;
    tabCount: number;
    reason: string | null;
  };
  desktop: DesktopAdapterStatus;
  policy: {
    readOnlyEnabled: boolean;
    allowScreenshots: boolean;
    actionsEnabled: boolean;
    requireApproval: boolean;
    desktopBridgeMode: DesktopBridgeMode;
  };
}

export interface AutomationMentionRequest {
  kind: AutomationMentionKind;
  targetId?: string;
  token?: string;
  includeScreenshot?: boolean;
}

export interface ResolvedAutomationContextItem {
  ok: boolean;
  kind: AutomationMentionKind;
  token: string;
  targetId: string | null;
  label: string;
  summary: string;
  text: string;
  truncated: boolean;
  screenshot: ScreenshotPayload | null;
  source: "cdp" | "desktop-slipwing" | "desktop-fallback" | "error";
  errorCode: string | null;
  errorMessage: string | null;
}

export interface AutomationActionRequest {
  actionKind: AutomationActionKind;
  targetId: string;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  deltaY?: number;
  approvalId?: string;
}

export interface AutomationApprovalRecord {
  id: string;
  userId: string;
  actionKind: AutomationActionKind;
  targetId: string;
  url: string | null;
  payloadDigest: string;
  summary: string;
  reason: string | null;
  status: AutomationApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  consumedAt: number | null;
}

export interface AutomationActionResult {
  ok: boolean;
  actionKind: AutomationActionKind;
  targetId: string;
  source: "cdp" | "desktop-slipwing";
  detail: string;
  approvalId: string | null;
}

export class AutomationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AutomationError";
    this.status = status;
    this.code = code;
  }
}

export function isAutomationMentionKind(value: unknown): value is AutomationMentionKind {
  return typeof value === "string" && (AUTOMATION_MENTION_KINDS as readonly string[]).includes(value);
}

export function isAutomationActionKind(value: unknown): value is AutomationActionKind {
  return typeof value === "string" && (AUTOMATION_ACTION_KINDS as readonly string[]).includes(value);
}

export function isDesktopBridgeMode(value: unknown): value is DesktopBridgeMode {
  return typeof value === "string" && (DESKTOP_BRIDGE_MODES as readonly string[]).includes(value);
}
