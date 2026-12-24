import { execFile } from "node:child_process";
import os from "node:os";
import { redactAutomationText } from "./policy.js";
import {
  AutomationError,
  MAX_DESKTOP_SCREENS,
  MAX_DESKTOP_WINDOWS,
  MAX_SNAPSHOT_TEXT_CHARS,
  type AutomationActionRequest,
  type DesktopAdapterStatus,
  type DesktopBridgeMode,
  type DesktopScreenSummary,
  type DesktopSnapshotResult,
  type DesktopWindowSummary,
} from "./types.js";

export interface DesktopAdapter {
  getStatus(mode: DesktopBridgeMode): Promise<DesktopAdapterStatus>;
  listWindows(): Promise<DesktopWindowSummary[]>;
  listScreens(): Promise<DesktopScreenSummary[]>;
  captureWindowSnapshot(
    windowId: string,
    options: { includeScreenshot?: boolean },
  ): Promise<DesktopSnapshotResult>;
  captureScreenSnapshot(
    screenId: string,
    options: { includeScreenshot?: boolean },
  ): Promise<DesktopSnapshotResult>;
  executeAction(request: AutomationActionRequest): Promise<{ detail: string }>;
}

const SLIPWING_PROBE_TIMEOUT_MS = 1_500;

function probeSlipwingBinary(): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "slipwing",
      ["--version"],
      { timeout: SLIPWING_PROBE_TIMEOUT_MS, windowsHide: true },
      (error) => {
        resolve(!error);
      },
    );
  });
}

function defaultFallbackScreens(): DesktopScreenSummary[] {
  return [
    {
      id: "primary",
      label: `Primary Display (${process.platform})`,
      width: 0,
      height: 0,
      scaleFactor: 1,
      isPrimary: true,
    },
  ];
}

function sanitizeWindow(win: DesktopWindowSummary): DesktopWindowSummary {
  return {
    id: String(win.id).trim().slice(0, 128),
    title: redactAutomationText(win.title, 180),
    appName: redactAutomationText(win.appName, 80),
    bounds: win.bounds
      ? {
          x: Math.round(win.bounds.x),
          y: Math.round(win.bounds.y),
          width: Math.max(0, Math.round(win.bounds.width)),
          height: Math.max(0, Math.round(win.bounds.height)),
        }
      : null,
    isActive: Boolean(win.isActive),
  };
}

/**
 * Default safe read-only fallback adapter. Never spawns shell commands, never
 * auto-installs dependencies, and refuses mutating desktop actions unless a
 * dedicated approval-gated slipwing/UIA adapter is wired in.
 */
export function createDefaultDesktopAdapter(): DesktopAdapter {
  let cachedProbe: { at: number; available: boolean } | null = null;

  const isSlipwingPresent = async (): Promise<boolean> => {
    const now = Date.now();
    if (cachedProbe && now - cachedProbe.at < 30_000) return cachedProbe.available;
    const available = await probeSlipwingBinary();
    cachedProbe = { at: now, available };
    return available;
  };

  return {
    async getStatus(mode: DesktopBridgeMode): Promise<DesktopAdapterStatus> {
      if (mode === "disabled") {
        return {
          available: false,
          backend: "disabled",
          platform: process.platform,
          reason: "desktop_bridge_disabled",
        };
      }
      if (process.platform !== "win32") {
        return {
          available: false,
          backend: "fallback",
          platform: process.platform,
          reason: "windows_uia_unavailable_on_platform",
        };
      }
      const hasSlipwing = await isSlipwingPresent();
      return {
        available: hasSlipwing,
        backend: hasSlipwing ? "slipwing" : "fallback",
        platform: process.platform,
        reason: hasSlipwing ? null : "slipwing_not_detected_readonly_fallback",
      };
    },

    async listWindows(): Promise<DesktopWindowSummary[]> {
      return [];
    },

    async listScreens(): Promise<DesktopScreenSummary[]> {
      return defaultFallbackScreens();
    },

    async captureWindowSnapshot(windowId: string): Promise<DesktopSnapshotResult> {
      return {
        id: windowId,
        title: `Window ${redactAutomationText(windowId, 64)}`,
        text: redactAutomationText(
          `Desktop UIA bridge unavailable on ${os.platform()}; window inspection fell back to metadata-only mode.`,
          MAX_SNAPSHOT_TEXT_CHARS,
        ),
        truncated: false,
        screenshot: null,
        source: "fallback",
      };
    },

    async captureScreenSnapshot(screenId: string): Promise<DesktopSnapshotResult> {
      return {
        id: screenId,
        title: `Screen ${redactAutomationText(screenId, 64)}`,
        text: redactAutomationText(
          `Desktop screen capture requires an active Windows UIA / slipwing adapter (platform: ${os.platform()}).`,
          MAX_SNAPSHOT_TEXT_CHARS,
        ),
        truncated: false,
        screenshot: null,
        source: "fallback",
      };
    },

    async executeAction(): Promise<{ detail: string }> {
      throw new AutomationError(
        503,
        "desktop_bridge_unavailable",
        "No approval-gated Windows UIA / slipwing action adapter is attached",
      );
    },
  };
}

export class DesktopBridge {
  private readonly adapter: DesktopAdapter;

  constructor(adapter: DesktopAdapter = createDefaultDesktopAdapter()) {
    this.adapter = adapter;
  }

  async getStatus(mode: DesktopBridgeMode): Promise<DesktopAdapterStatus> {
    return this.adapter.getStatus(mode);
  }

  async listWindows(mode: DesktopBridgeMode): Promise<DesktopWindowSummary[]> {
    if (mode === "disabled") return [];
    const windows = await this.adapter.listWindows();
    return windows.slice(0, MAX_DESKTOP_WINDOWS).map(sanitizeWindow);
  }

  async listScreens(mode: DesktopBridgeMode): Promise<DesktopScreenSummary[]> {
    if (mode === "disabled") return [];
    const screens = await this.adapter.listScreens();
    return screens.slice(0, MAX_DESKTOP_SCREENS).map((screen) => ({
      id: String(screen.id).trim().slice(0, 128),
      label: redactAutomationText(screen.label, 120),
      width: Math.max(0, Math.round(screen.width)),
      height: Math.max(0, Math.round(screen.height)),
      scaleFactor: screen.scaleFactor > 0 && Number.isFinite(screen.scaleFactor) ? screen.scaleFactor : 1,
      isPrimary: Boolean(screen.isPrimary),
    }));
  }

  async captureWindow(
    mode: DesktopBridgeMode,
    windowId: string,
    includeScreenshot: boolean,
  ): Promise<DesktopSnapshotResult> {
    if (mode === "disabled") {
      throw new AutomationError(403, "desktop_bridge_disabled", "Desktop bridge is disabled by policy");
    }
    const snap = await this.adapter.captureWindowSnapshot(windowId, { includeScreenshot });
    return {
      ...snap,
      title: redactAutomationText(snap.title, 180),
      text: redactAutomationText(snap.text, MAX_SNAPSHOT_TEXT_CHARS),
    };
  }

  async captureScreen(
    mode: DesktopBridgeMode,
    screenId: string,
    includeScreenshot: boolean,
  ): Promise<DesktopSnapshotResult> {
    if (mode === "disabled") {
      throw new AutomationError(403, "desktop_bridge_disabled", "Desktop bridge is disabled by policy");
    }
    const snap = await this.adapter.captureScreenSnapshot(screenId, { includeScreenshot });
    return {
      ...snap,
      title: redactAutomationText(snap.title, 180),
      text: redactAutomationText(snap.text, MAX_SNAPSHOT_TEXT_CHARS),
    };
  }

  async executeAction(
    mode: DesktopBridgeMode,
    request: AutomationActionRequest,
  ): Promise<{ detail: string }> {
    if (mode !== "approval-gated") {
      throw new AutomationError(
        403,
        "desktop_actions_disabled",
        `Desktop bridge mode "${mode}" does not permit UI actions`,
      );
    }
    const result = await this.adapter.executeAction(request);
    return { detail: redactAutomationText(result.detail, 240) };
  }
}
